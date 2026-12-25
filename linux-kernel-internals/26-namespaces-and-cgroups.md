# Chapter 26: Namespaces and cgroups

This chapter describes how Linux 7.4 on x86_64 turns a single kernel into many isolated views of the system — namespaces — and how it groups tasks into hierarchies that distribute and limit resources — cgroups — and how the two are assembled into what user space calls a container. This chapter owns invariant C8, kernel primitives for partitioning and accounting turned into isolation by namespaces and cgroups, and links to the owners of the other invariants it consumes: C2 in [Chapter 4, Processes and threads](04-processes-and-threads.md) and C3 in [Chapter 5, Scheduling](05-scheduling.md).

Validated against: Linux 7.4 (x86_64)

## 26.1 Two orthogonal primitives: namespaces and cgroups

A process on a modern Linux system lives inside two independent sets of kernel machinery. The first set answers the question *what can this task see?* It determines which host name `uname()` returns, which process identifiers are visible, which network devices and routing tables exist, which mount tree is rooted at `/`, which IPC objects an identifier names, which clock offsets apply, which cgroup paths are reported, and which user and group IDs map to kernel credentials. That set is the namespace subsystem. The second set answers the question *how much of the machine can this task consume?* It attaches tasks to nodes in one or more trees and lets controllers on those trees distribute CPU time, I/O bandwidth, process counts, hugepages, RDMA resources, and — when compiled in — memory. That set is the cgroup subsystem.

> **Concept owner (C8):** At the operating-system level, the kernel must be able to partition and account for resources so that one machine can present many isolated views to its tasks; namespaces provide the partition of what a task can see, and cgroups provide the accounting of how much it can consume. The 7.4 namespace and cgroup object models and their assembly into containers below implement this invariant.

The two are orthogonal by design. A namespace changes the *names* and *visibility* of objects; it does not by itself throttle consumption. A cgroup changes the *accounting and limits* applied to tasks; it does not by itself hide objects. Container runtimes use both: a fresh collection of namespaces gives the enclosed process a private view of the system, and a cgroup subtree gives it a bounded share of the host. Seccomp filters, capability sets, and LSM policy add further constraints, but those belong to other chapters. This chapter owns the namespace model and the cgroup model and explains their assembly boundary.

Understanding the pair requires reading them at the level of kernel objects, not just user-visible syscalls. `clone()`, `unshare()`, and `setns()` are the user-facing entry points for namespaces, but the kernel's real unit of isolation is the `struct nsproxy` referenced by each task and the set of per-namespace objects it points to. Likewise, writing a PID into a cgroup's `cgroup.procs` file is the user-visible act, but the kernel's real unit of scheduling and accounting is the `struct css_set` and the `struct cgroup_subsys_state` objects it aggregates. This chapter follows those kernel objects.

### 26.1.1 Ownership boundary

This chapter is the single owning definition for the namespace model, for cgroup v2 core, for resource-control concepts, and for memory cgroup architecture. Several sibling chapters consume those definitions and must not be re-derived here.

[Chapter 4, Processes and threads](04-processes-and-threads.md) owns task creation and destruction. It explains how `copy_process()` builds a task and where PID allocation happens; this chapter picks up at the namespace attachment point and explains how a PID namespace is created and how a task becomes a member of it. [Chapter 8, Interprocess communication](08-interprocess-communication.md) owns the internals of `struct ipc_namespace`: the semaphore, message-queue, and shared-memory ID tables, the mqueue filesystem mount, and the limits. This chapter names the IPC namespace as one member of the namespace set and links to chapter 8 for how its objects behave; it does not re-derive the ID allocator or the `ipc_ids` arrays.

[Chapter 5, Scheduling](05-scheduling.md) owns scheduling classes, runqueues, EEVDF, and load tracking. It links here for the cgroup CPU controller's bandwidth accounting and cpuset interaction. [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md) owns reclaim and the `struct lruvec` paths; it links here for the memory controller, which this chapter owns. [Chapter 18, Virtual filesystem](18-virtual-filesystem.md) owns VFS objects such as `struct vfsmount`, `struct dentry`, and the mount tree; this chapter explains how a mount namespace copies that tree but leaves the VFS semantics to chapter 18. [Chapter 6, System calls and entry](06-system-calls-and-entry.md) owns seccomp; this chapter names seccomp only as a policy primitive that containers combine with namespaces and cgroups and points the reader to chapter 6 for filter semantics.

Memory cgroups deserve a specific note because they straddle chapters. The `struct mem_cgroup` definition, its css lifecycle, and its controller registration are authoritative here. The reclaim walk that consumes a memory cgroup's `struct lruvec` is authoritative in chapter 16. This chapter explains the controller and its accounting objects; it does not repeat the reclaim state machine.

### 26.1.2 Reference configuration in one paragraph

The source of truth is the Linux 7.4 source tree and the reference configuration is upstream `arch/x86/configs/x86_64_defconfig`. Namespace support is on: `CONFIG_NAMESPACES` is enabled by `default !EXPERT` at `init/Kconfig:1206-1217` because `EXPERT` is absent from the defconfig, its `MULTIUSER` dependency is `default y` at `init/Kconfig:1573-1576`, and the UTS, time, IPC, PID, and network namespace symbols are `default y` at `init/Kconfig:1218-1285`. Mount and cgroup namespaces have no standalone Kconfig symbol. `CONFIG_USER_NS` is NOT SET: it is `default n` at `init/Kconfig:1243-1256`, absent from the defconfig, and no `select USER_NS` exists. Cgroups are on with `CONFIG_CGROUPS=y` at line 14 and a broad controller set at lines 15-26 and 58-60, 117. Critically for resource control, `CONFIG_MEMCG`, `CONFIG_CGROUP_WRITEBACK`, `CONFIG_CGROUP_BPF`, `CONFIG_CFS_BANDWIDTH`, and `CONFIG_RT_GROUP_SCHED` are all NOT SET in the reference build, while `CONFIG_FAIR_GROUP_SCHED` is enabled because it defaults to `CONFIG_CGROUP_SCHED`. This chapter is therefore written about cgroup v2 core with a compiled-in controller set that does **not** include the memory controller, CPU bandwidth throttling, real-time group scheduling, or BPF-based cgroup device filtering. Section 26.9 gives the full configuration table.

> **Then and now:** Early cgroup deployments used the v1 model of one hierarchy per controller, which could not safely express nested resource distribution and forced controllers into separate mounts. The unified cgroup v2 hierarchy replaced that arrangement, and the controller files in this chapter describe the v2 interface; the v1 control path still exists in `kernel/cgroup/cgroup-v1.c` for legacy mounts.

## 26.2 The namespace object model

### 26.2.1 `struct nsproxy`

`struct nsproxy` is declared at `include/linux/nsproxy.h:32`. It is the per-task handle for a complete namespace set. Its fields are pointers to the concrete namespace objects: `uts_ns`, `ipc_ns`, `mnt_ns`, `pid_ns_for_children`, `net_ns`, `time_ns`, `time_ns_for_children`, and `cgroup_ns`. A `refcount_t count` tracks how many tasks share the proxy.

The design has an important consequence stated in the header comment at `include/linux/nsproxy.h:16-31`: the proxy is shared by tasks that share all their namespaces, and as soon as a single namespace is cloned or unshared the proxy is copied. This is copy-on-write at the namespace-set granularity. A fork with no namespace flags merely increments the proxy's reference count. A `clone()` with `CLONE_NEWNET` allocates a fresh `struct nsproxy`, copies every namespace pointer into it, and replaces only the network pointer. The cost of isolation is therefore one proxy allocation plus one reference count per unaffected namespace, not a duplication of every namespace object.

Two fields deserve special attention. `pid_ns_for_children` is not necessarily the namespace of the task itself; it is the namespace that the task's children will enter. The comment at `include/linux/nsproxy.h:20-22` explains that the active PID namespace is an exception and is obtained through `task_active_pid_ns()`. This split is what makes `unshare(CLONE_NEWPID)` behave correctly: the calling task stays in its current PID namespace, but its children are born into the new one. The time namespace has the same pattern with `time_ns` and `time_ns_for_children`.

`struct nsset` at `include/linux/nsproxy.h:54` is the companion object for `setns()`. It bundles a candidate `struct nsproxy`, a `struct fs_struct`, and a set of credentials, with a `flags` word recording which namespace is being installed. The helper `nsset_cred()` at `include/linux/nsproxy.h:61-67` returns a modifiable credential pointer only when `CLONE_NEWUSER` is in play, because only a user-namespace change may alter credentials. This is the mechanism by which `setns()` validates an entire namespace set before committing it.

### 26.2.2 `struct ns_common` and the proc namespace operations

Every concrete namespace embeds a `struct ns_common` as its first or near-first member. It is declared at `include/linux/ns/ns_common_types.h:112` and carries a `ns_type`, a `ns_flags` word, a `struct dentry *stashed` for the `/proc/ns` handle, a pointer to `const struct proc_ns_operations`, an inode number, an optional `ns_security` blob under `CONFIG_SECURITY`, the embedded `struct ns_tree` that holds the namespace-tree nodes and active-reference count, and an `ns_rcu` head for deferred freeing. The `proc_ns_operations` table is what gives each namespace type its `get`, `put`, `install`, and `owner` behavior, and the extern declarations at `include/linux/ns/ns_common_types.h:32-41` enumerate the operations objects: `netns_operations`, `utsns_operations`, `ipcns_operations`, `pidns_operations`, `pidns_for_children_operations`, `userns_operations`, `mntns_operations`, `cgroupns_operations`, `timens_operations`, and `timens_for_children_operations`.

The `pidns_for_children_operations` and `timens_for_children_operations` entries are the proc-side reflection of the split fields in `struct nsproxy`. A process can inspect or enter the namespace its children will use through a distinct proc entry, which is how tools avoid the confusing semantics of entering the namespace the process itself currently occupies.

The `ns_common_free()` and `__ns_common_init()` helpers at `include/linux/ns_common.h:21-22` centralize the ID and reference-count initialization, while `to_ns_common()` at `include/linux/ns/ns_common_types.h:128` uses C `_Generic` to convert a typed namespace pointer to its embedded common object. The comment at `include/linux/ns/ns_common_types.h:43-102` specifies a two-tier reference model: `__ns_ref` (`refcount_t`) controls memory lifetime and pins the namespace on its namespace tree, while `__ns_ref_active` (`atomic_t`) counts active users and controls visibility through namespace file handles, `statns(2)`, and `listns(2)` at `kernel/nstree.c:751`. Initial namespaces start with `__ns_ref_active` equal to one and remain permanently active; a non-initial namespace can transition from active to inactive and back to active when a socket or file handle resurrects it. `__ns_common_init()` allocates the namespace ID before calling `security_namespace_init(ns)` at `kernel/nscommon.c:90`, so an LSM can track the namespace by ID even before it is reachable from user space; `security_namespace_install()` at `kernel/nsproxy.c:390` performs the matching check when a task enters a namespace.

The `proc_ns_operations` table supplies the four verbs that generic namespace code needs. Its `get` method resolves a namespace from a task, its `put` method releases the reference, its `install` method validates and performs a `setns()` into a namespace of that type, and its `owner` method returns the owning user namespace. This is why every namespace type declares one of these tables and why the setns path can be written once: the syscall resolves the target file to a `struct ns_common`, dispatches through its `ops`, and lets the type-specific `install` method decide whether the transition is legal. For the split PID and time namespaces, the two operations objects let a task enter either the namespace it occupies or the namespace its children will use. The `inum` field gives each namespace a stable inode number under `/proc/ns`, which is how tools hold a namespace open after the creating task has exited.

### 26.2.3 The eight namespace types

The kernel exposes eight namespace types. This section names their defining structures and states what each isolates; the sections that follow explain creation and teardown.

**UTS namespace.** `struct uts_namespace` is at `include/linux/uts_namespace.h:11`. It holds a `struct new_utsname name`, an owning `struct user_namespace *user_ns`, a `struct ucounts *ucounts`, and the embedded `struct ns_common`. The `name` field is what `uname()` reports: the system name, node name, release, version, machine, and domain name. `copy_utsname()` creates a new instance when `CLONE_NEWUTS` is set. This is the simplest namespace: there is no resource table to share, only a name structure to copy.

**IPC namespace.** `struct ipc_namespace` is at `include/linux/ipc_namespace.h:31`. It holds three `struct ipc_ids` arrays for semaphores, message queues, and shared memory, the associated limits (`sem_ctls`, `msg_ctlmax`, `shm_ctlmax`, and the mqueue controls), a `struct vfsmount *mq_mnt` for the mqueue filesystem, and its owning user namespace and ucounts. Its internals are owned by [Chapter 8, Interprocess communication](08-interprocess-communication.md); this chapter only notes that the namespace is one pointer in `struct nsproxy` and that `copy_ipcs()` clones it under `CLONE_NEWIPC` subject to the SysV undo-list restriction described in section 26.3.1.

**PID namespace.** `struct pid_namespace` is at `include/linux/pid_namespace.h:26`. It contains an `struct idr idr` for PID allocation, a `child_reaper`, a `struct kmem_cache *pid_cachep`, a `level`, a `pid_max`, a `parent` pointer, the owning user namespace, and the embedded `struct ns_common`. The `parent` chain is what makes PID namespaces hierarchical: a PID is visible in its own namespace and all descendant namespaces but not in ancestors. `task_active_pid_ns()` resolves the namespace a task is currently in, which as noted is distinct from `pid_ns_for_children`.

The `level` field records the depth of the namespace in that parent chain, and the root `init_pid_ns` sits at level zero. When a task is assigned a PID, the allocator walks the `struct pid` object's namespace levels so that a single `struct pid` can carry a number for each namespace from the task's level up to the root. This is why the same process can have PID 1 in a container's PID namespace and a much larger PID on the host: both numbers are stored in the same object at different levels, and a lookup in a given namespace returns the number appropriate to that level. The `child_reaper` field identifies the task that adopts orphans in that namespace, which is the namespace's init process; the PID namespace is the only namespace type with this reaping semantics, and [Chapter 7, Signals](07-signals.md) owns the delivery path that consults it. The `pid_max` field bounds the numbers this namespace can allocate, and the `struct ctl_table_set set` under `CONFIG_SYSCTL` gives it private sysctl state. `copy_pid_ns()` creates a new instance under `CLONE_NEWPID`, but as noted the calling task's own active namespace does not change; only its descendants enter the new namespace.

**Mount namespace.** `struct mnt_namespace` is at `fs/mount.h:10`. It holds the root `struct mount *`, an rbtree of mounts protected by `namespace_sem`, the owning user namespace, a wait queue, an event counter, mount counts, and the common object. A mount namespace is the isolation of the filesystem tree: two tasks in different mount namespaces can see different roots, different mounts, and different propagation behavior even though they share the same underlying superblocks. The VFS objects themselves are owned by [Chapter 18, Virtual filesystem](18-virtual-filesystem.md).

**Network namespace.** `struct net` is at `include/net/net_namespace.h:61`. It is the largest of the namespace objects. It carries a `struct list_head list` linking all network namespaces, a `struct ns_common ns`, the owning `struct user_namespace *user_ns`, an `struct idr netns_ids`, device lists and hash tables, `struct netns_core`, `struct netns_mib`, `struct netns_ipv4`, and conditionally `struct netns_ipv6` and other protocol families. Enabling `CONFIG_NET_NS` gives each namespace an independent set of network devices, addresses, routing tables, firewall rules, and protocol state. The reference build sets `CONFIG_NET=y` at `arch/x86/configs/x86_64_defconfig:63`, satisfying the `NET` dependency of `CONFIG_NET_NS`.

The `struct net` object is the largest namespace because almost every protocol subsystem has per-namespace state. The fields `dev_base_head`, `dev_name_head`, `dev_index_head`, and `dev_by_index` index the network devices that belong to this namespace; a device belongs to exactly one network namespace, which is why moving a device between namespaces requires the `netns` netlink operation rather than a simple pointer change. The `list` head links all live network namespaces, and the `exit_list` and `cleanup_list` heads support the ordered teardown in which pernet exit methods run before the namespace is freed. Subsystems register their per-namespace state through `register_pernet_subsys()` so that creating a network namespace allocates that state and destroying one releases it in the correct order. The `loopback_dev` field points at the mandatory loopback device that each namespace owns. `copy_net_ns()` creates a new instance under `CLONE_NEWNET`; the new namespace starts with fresh protocol state and a loopback device but no inherited physical devices, which is why a container's network namespace normally gets a virtual Ethernet pair moved into it by user space after creation.

**Time namespace.** `struct time_namespace` is at `include/linux/time_namespace.h:24`. It holds `struct timens_offsets offsets` with monotonic and boottime offsets, a `struct page *vvar_page` under `CONFIG_TIME_NS_VDSO`, a `frozen_offsets` flag, and the common objects. A time namespace does not change the rate of time — the comment at `include/linux/time_namespace.h:32` makes clear that offsets are fixed once a task has joined — it shifts the origin of the `CLOCK_MONOTONIC` and `CLOCK_BOOTTIME` clocks. `CONFIG_TIME_NS` is `default y` at `init/Kconfig:1225-1231`, and the vDSO half is gated by `CONFIG_TIME_NS_VDSO`, which depends on `GENERIC_GETTIMEOFDAY` selected at `arch/x86/Kconfig:183`.

The `vvar_page` field is the mechanism by which the offset reaches user space without a system call. The vDSO data page is mapped into each task's address space, and the time namespace code installs a namespace-specific page so that `clock_gettime()` can add the offset in user mode. `find_timens_vvar_page()` at `kernel/time/namespace_vdso.c:71` locates that page during VMA setup, and `timens_commit()` at `kernel/time/namespace_vdso.c:140` calls the file-local `vdso_join_timens()` at `kernel/time/namespace_vdso.c:125` to zap the special vvar mapping so it is re-faulted with the new layout; `timens_on_fork()` at `kernel/time/namespace.c:213` is the fork-time caller. The helpers `timens_add_monotonic()` and `timens_add_boottime()` at `include/linux/time_namespace.h:73` and `include/linux/time_namespace.h:80` apply the offsets to kernel-side timestamps. This is why a time namespace cannot cheaply change its offsets after tasks have joined: those tasks may already have cached the old `vvar_page`, and the `frozen_offsets` flag records the point after which further changes are rejected. The vDSO and address-space mapping themselves are owned by [Chapter 6, System calls and entry](06-system-calls-and-entry.md) and [Chapter 15, Process address space](15-process-address-space.md); this chapter owns only the namespace object and its lifecycle.

**User namespace.** `struct user_namespace` is at `include/linux/user_namespace.h:76`. It holds `struct uid_gid_map` arrays for user IDs, group IDs, and project IDs, a `parent` pointer, a `level`, an `owner` and `group`, the common object, and with `CONFIG_KEYS` a set of keyrings. User namespaces map IDs inside the namespace to IDs outside it and are the basis for unprivileged container operation. In the reference build `CONFIG_USER_NS` is NOT SET, so user namespace creation is not available; the structure is still compiled because other subsystems reference `init_user_ns`, but the `CLONE_NEWUSER` path is not usable. The security consequences are owned by [Chapter 27, Security and hardening](27-security-and-hardening.md).

**Cgroup namespace.** `struct cgroup_namespace` is at `include/linux/cgroup_namespace.h:7`. It holds the common object, an owning user namespace, ucounts, and a `struct css_set *root_cset` that defines the cgroup path treated as `/` inside the namespace. `copy_cgroup_ns()` at `kernel/cgroup/namespace.c:48` installs a new cgroup namespace under `CLONE_NEWCGROUP`, pins the current task's css set as the new root, and requires `CAP_SYS_ADMIN`. Cgroup namespaces virtualize cgroup paths: a task sees its own cgroup as the root rather than its full path from the host's root. There is no standalone Kconfig symbol; `namespace.o` is compiled unconditionally under `CONFIG_CGROUPS` at `kernel/cgroup/Makefile:2`.

The `root_cset` field is the whole trick. When a cgroup namespace is created, `copy_cgroup_ns()` pins the creating task's current css set as the namespace root, and subsequent path rendering uses that set as the origin. `cgroup_path_ns()` renders a cgroup path relative to that origin, so a task whose host path is `/kubepods/burstable/pod123/abc` can see its own cgroup as `/` and its children as `/child`. The namespace does not change which cgroup the task belongs to or what its controllers account; it only changes the names reported through `/proc/self/cgroup` and the paths visible in cgroup files. `cgroupns_install()` at `kernel/cgroup/namespace.c:90` requires `CAP_SYS_ADMIN` in both the caller's and the target namespace's user namespace, which prevents a task from entering a cgroup namespace whose root it cannot legitimately observe.

### 26.2.4 The `init_nsproxy` and the shared root namespaces

`init_nsproxy` is defined at `kernel/nsproxy.c:32-50`. It is the namespace set of the initial task and the template from which all others are derived. Its initializers show which namespaces are compiled in: `uts_ns` is unconditionally `&init_uts_ns`; `ipc_ns` is `&init_ipc_ns` when `CONFIG_POSIX_MQUEUE` or `CONFIG_SYSVIPC` is set; `mnt_ns` is `NULL` because the initial mount namespace is created lazily; `pid_ns_for_children` is `&init_pid_ns`; `net_ns` is `&init_net` under `CONFIG_NET`; `cgroup_ns` is `&init_cgroup_ns` under `CONFIG_CGROUPS`; and `time_ns` and `time_ns_for_children` are `&init_time_ns` under `CONFIG_TIME_NS`. This initializer is a compact, source-verified inventory of which namespace types exist in the reference build.

Note what is absent: there is no `user_ns` field in `struct nsproxy` at all. The user namespace is reachable through the task's credentials, `cred->user_ns`, rather than through the proxy. This is why `struct nsset` carries a `cred` pointer and why `nsset_cred()` special-cases `CLONE_NEWUSER`. The user namespace is conceptually a namespace but structurally travels with credentials, not with `nsproxy`.

## 26.3 Namespace creation, switching, and teardown

### 26.3.1 `copy_namespaces()` and the clone path

`copy_namespaces()` at `kernel/nsproxy.c:169` is called from the fork/clone path with the 64-bit clone flags and the new task. Its first decision, at lines 175-182, is the fast path: if no namespace-creating flag other than `CLONE_NEWUSER` is present, and either `CLONE_VM` is set or the time namespace is not split for children, it simply calls `get_nsproxy()` and returns. When a namespace flag is present, it requires `ns_capable(user_ns, CAP_SYS_ADMIN)`; without that capability it returns `-EPERM`. This is the central privilege gate for namespace creation in this build, where user namespaces are unavailable.

A specific incompatibility is enforced at lines 191-193. `CLONE_NEWIPC` combined with `CLONE_SYSVSEM` returns `-EINVAL`, because a new IPC namespace detaches from the semaphore undo list, while `CLONE_SYSVSEM` means sharing the undo list with the parent. The comment at `kernel/nsproxy.c:184-190` explains that semaphores from the old namespace would become unreachable. This is a good example of why namespaces cannot be treated as fully independent toggles: their interaction with other clone flags has to be validated.

If validation succeeds, `copy_namespaces()` calls `create_new_namespaces()` at line 195. For a fork with `CLONE_VM` clear, it also calls `timens_on_fork()` at line 200, then takes an active reference on the new proxy's namespaces with `nsproxy_ns_active_get(new_ns)` at line 202 and publishes `tsk->nsproxy = new_ns` at line 203. Any failure is propagated as an error pointer and the task keeps its original proxy.

### 26.3.2 `create_new_namespaces()` and rollback

`create_new_namespaces()` at `kernel/nsproxy.c:88` allocates a fresh proxy through `create_nsproxy()` at line 95 and then populates each pointer in a fixed order: mount at line 99, UTS at line 106, IPC at line 112, PID for children at line 118, cgroup at line 125, network at line 132, and time for children at line 138. The time namespace of the task itself is taken from the old proxy with `get_time_ns()` at line 144. Each copy helper receives the clone flags and decides whether to duplicate or share: when its flag is absent, the helper simply takes a reference and returns the old object.

The function is a careful rollback chain. Each failure jumps to a label in lines 148-162 that releases the namespaces already acquired, in reverse order, and finally frees the proxy with `kmem_cache_free(nsproxy_cachep, new_nsp)` at line 161. This ordering is not cosmetic: `put_net()`, `put_cgroup_ns()`, `put_pid_ns()`, `put_ipc_ns()`, `put_uts_ns()`, and `put_mnt_ns()` each balance the reference a copy helper took. A reader tracing a partial clone failure can see that no namespace object leaks and that the old proxy is untouched.

### 26.3.3 `unshare`, `setns`, and `switch_task_namespaces()`

`unshare_nsproxy_namespaces()` at `kernel/nsproxy.c:211` handles the `unshare()` system call. It checks the same namespace flag mask, requires `CAP_SYS_ADMIN` in the appropriate user namespace at line 222, translates the 32-bit `UNSHARE_EMPTY_MNTNS` alias into the distinct 64-bit `CLONE_EMPTY_MNTNS` at lines 229-232, builds a new proxy through `create_new_namespaces()` at line 234, and returns it to the caller for installation; the caller owns the task-lock sequencing. It does not itself switch the task.

`switch_task_namespaces()` at `kernel/nsproxy.c:245` is the commit primitive. It calls `might_sleep()`, takes an active reference on the incoming namespaces with `nsproxy_ns_active_get(new)` at lines 251-252, takes `task_lock(p)`, swaps `p->nsproxy` with the new proxy, releases the lock, and finally drops the old proxy with `put_nsproxy()` at line 260. The header comment at `include/linux/nsproxy.h:69-93` states the access rules: only the current task may change a task's proxy or any pointer within it, and the task lock must be held while doing so; reading one's own namespaces needs no precaution; accessing another task's namespaces requires the task lock. `exit_nsproxy_namespaces()` at `kernel/nsproxy.c:263` is a thin wrapper that switches to `NULL` during task teardown; the companion `exit_cred_namespaces()` at line 279 drops the active reference on the exiting task's user namespace, balanced by `get_cred_namespaces()` at line 274 on fork and `switch_cred_namespaces()` at line 268 on credential replacement. `exec_task_namespaces()` at `kernel/nsproxy.c:284` handles the subtle case where a time namespace was split for children: on `execve()` the task must acquire a fresh proxy so that its own time namespace matches what its children will use.

`setns()` follows a different route. It resolves the target namespace through the proc namespace operations and builds an `struct nsset`, then `validate_ns()` at `kernel/nsproxy.c:386` calls `security_namespace_install()` before the namespace-specific `install` method. That method — `cgroupns_install()` at `kernel/cgroup/namespace.c:90` is a representative example — validates capabilities in both the caller's and the target's user namespace before swapping the pointer. The cgroup namespace install method checks `ns_capable()` on both user namespaces at lines 96-98 and returns early when the task is already in the target namespace.

### 26.3.4 The mount namespace copy path

`copy_mnt_ns()` at `fs/namespace.c:4443` is the most involved copy helper because it duplicates a tree rather than a flat object. When `CLONE_NEWNS` is absent it takes a reference and returns the old namespace. Otherwise it calls `alloc_mnt_ns()` and performs two passes. The first pass copies the tree topology: `copy_tree()` is called at `fs/namespace.c:4486` with flags including `CL_COPY_UNBINDABLE | CL_EXPIRE`, plus `CL_SLAVE` when the user namespace changes. The second pass rewrites the task's `fs_struct` root and working directory to point into the new tree and marks the copied mounts as belonging to the new namespace.

The significance for this chapter is the ownership boundary. The namespace copy is a VFS tree operation, and the semantics of `copy_tree()`, mount propagation, and the `struct mount` objects belong to [Chapter 18, Virtual filesystem](18-virtual-filesystem.md). This chapter's claim is narrower: a mount namespace is a `struct mnt_namespace` referenced by `struct nsproxy`, created by duplicating the mount tree, so that subsequent mounts and unmounts in one namespace do not affect the other.

### 26.3.5 Namespace tree diagram

The PID and time namespaces are hierarchical; the other types form a flat set per task. The diagram below shows a representative arrangement: a host with two containers, each with its own mount, network, UTS, IPC, cgroup, and time namespaces, and a two-level PID namespace tree. The user namespace is drawn as unavailable in the reference build.

```mermaid
flowchart TB
    HOST["Initial namespace set (host)"]
    HOST -->|"uts_ns"| UTS0["init UTS"]
    HOST -->|"mnt_ns"| MNT0["init mount ns"]
    HOST -->|"net_ns"| NET0["init net ns"]
    HOST -->|"ipc_ns"| IPC0["init IPC ns"]
    HOST -->|"cgroup_ns"| CG0["init cgroup ns"]
    HOST -->|"time_ns"| TM0["init time ns"]
    HOST -->|"pid_ns_for_children"| PID0["init PID ns (level 0)"]

    PID0 -->|"child reaper"| PID1["Container A PID ns (level 1)"]
    PID0 -->|"child reaper"| PID2["Container B PID ns (level 1)"]

    PID1 --- NA["Container A namespace set"]
    PID2 --- NB["Container B namespace set"]

    NA --> UTSA["UTS: hostname A"]
    NA --> MNTA["mount ns: private root A"]
    NA --> NETA["net ns: veth, ns A"]
    NA --> IPCA["IPC ns: private IDs A"]
    NA --> CGA["cgroup ns: root at /a.slice"]
    NA --> TMA["time ns: offsets A"]

    NB --> UTSB["UTS: hostname B"]
    NB --> MNTB["mount ns: private root B"]
    NB --> NETB["net ns: veth, ns B"]
    NB --> IPCB["IPC ns: private IDs B"]
    NB --> CGB["cgroup ns: root at /b.slice"]
    NB --> TMB["time ns: offsets B"]

    USR["user ns: CONFIG_USER_NS NOT SET"]
    USR -.->|"unavailable in reference build"| NA
    USR -.->|"unavailable in reference build"| NB
```

Each container's namespace set is a distinct `struct nsproxy`. The PID namespaces form a tree because a task in `PID1` still has a visible parent in `PID0`; the other namespace types are independent instances with no parent-child visibility relationship. The cgroup namespaces root their cgroup paths at different subtrees, which is why container A sees its own cgroup as `/` rather than `/a.slice`.

### 26.3.6 Lifetime and reference counting

Every namespace object is reference counted, and `struct nsproxy` itself carries a `refcount_t count`. `nsproxy_free()` at `kernel/nsproxy.c:64-75` releases one reference on each of the eight namespace pointers with `put_mnt_ns()`, `put_uts_ns()`, `put_ipc_ns()`, `put_pid_ns()`, two `put_time_ns()` calls, `put_cgroup_ns()`, and `put_net()`, then frees the proxy from `nsproxy_cachep`. `deactivate_nsproxy()` at `kernel/nsproxy.c:77-81` first calls `nsproxy_ns_active_put(ns)` to drop the active references that made the namespaces visible in their namespace trees, and `put_nsproxy()` at `include/linux/nsproxy.h:108-113` calls `deactivate_nsproxy()` when the proxy's last reference goes away. The ordinary `__ns_ref` count therefore tracks memory lifetime and tree pinning, while `__ns_ref_active` tracks whether tasks, namespace file descriptors, or bind mounts still use the namespace; a namespace becomes invisible to `listns()` and namespace handle lookup only after its active count reaches zero, and is freed only after its main reference count reaches zero and the RCU grace period completes.

## 26.4 Cgroup v2 core objects

### 26.4.1 The default hierarchy and unified control

Cgroup v2 is defined by a single hierarchy of cgroups, the default hierarchy rooted at `cgrp_dfl_root`. The `struct cgroup_root` container is at `include/linux/cgroup-defs.h:666`; it holds a `struct kernfs_root *kf_root`, a `subsys_mask` of attached subsystems, a `hierarchy_id`, a `root_list` linkage, and the root `struct cgroup cgrp` followed by its ancestor storage. In v2 all enabled controllers are attached to this one tree, and a controller's knobs appear only in cgroups where that controller has been enabled for children. This is the structural difference from v1, where each controller could live on its own hierarchy.

`struct cgroup` is at `include/linux/cgroup-defs.h:486`. It embeds a `struct cgroup_subsys_state self` with a null `ss` pointer that points back to the cgroup, a `level` giving its depth, `nr_descendants` and population counters, a `struct kernfs_node *kn`, file handles for `cgroup.procs`, `cgroup.events`, and the pressure files, a `subtree_control` bitmask, an array of `struct cgroup_subsys_state` pointers indexed by subsystem ID, a `struct cgroup_root *root`, and lists linking it to css sets. The `subtree_control` field at line 550 is the user-visible controller-enable state; `subtree_ss_mask` at line 551 is the effective mask including implicitly enabled controllers. Controller knobs are made available only when the controller is enabled in `subtree_control`, as the comment at lines 543-549 explains.

### 26.4.2 `struct cgroup_subsys_state`

`struct cgroup_subsys_state` is defined at `include/linux/cgroup-defs.h:181`. The comment at lines 174-180 calls it the fundamental structural building block that controllers deal with: it is the per-subsystem, per-cgroup state. A controller embeds its own state structure as the first member of a `struct cgroup_subsys_state` so that it can recover its controller-specific object by a simple cast. `struct mem_cgroup` demonstrates this: its first field is `struct cgroup_subsys_state css` at `include/linux/memcontrol.h:197`.

The fields matter for understanding resource control. `cgroup` and `ss` are public and immutable (marked "PI" in the comment) and may be read without synchronization. A `struct percpu_ref refcnt` provides the lightweight reference counting used on hot paths through `css_get()` and `css_put()`. The `sibling` and `children` list heads link the css into the controller's tree. An `id` is unique within a subsystem and `serial_nr` gives a global monotonic order used for resumable iterations. `online_cnt` prevents a parent from being offlined before its children. A `parent` pointer gives the controller-specific tree. `struct cgroup_subsys_state *rstat_flush_next` is a scratch field for the rstat flush path that updates hierarchical statistics.

The rstat machinery is how v2 keeps resource counters cheap to update and efficient to read. Controllers update per-CPU cached deltas in `rstat_cpu`, and a flush propagates them up the `parent` chain when a user reads a statistic file. The initialization sites are documented in the comment at `include/linux/cgroup-defs.h:191-205`: root csses are initialized in `cgroup_init()` or `cgroup_init_subsys()`, non-root csses in `cgroup_create()` or `css_create()`.

### 26.4.3 `struct css_set`

`struct css_set` is at `include/linux/cgroup-defs.h:286`. Its comment at lines 287-291 explains the design: it holds one `struct cgroup_subsys_state` pointer per subsystem, which saves space in `struct task_struct` and makes fork and exit cheap because a single reference count adjustment covers the whole set. The `subsys[CGROUP_SUBSYS_COUNT]` array is immutable after creation except for the initial set during boot.

A `struct css_set` is therefore a task's complete cgroup membership. When a task is migrated, the kernel does not rewrite per-controller state in the task; it moves the task from one css set to another. The `tasks`, `mg_tasks`, and `dying_tasks` lists at `include/linux/cgroup-defs.h:318-320` track member tasks, tasks in migration, and tasks awaiting teardown, all protected by `css_set_lock`. `dom_cset` points to the domain css set for threaded subtrees, and `dfl_cgrp` records the default cgroup. `cgrp_links` lists the `cgrp_cset_links` connecting this css set to the cgroups it references. An `struct hlist_node hlist` places the set in the global hash table keyed by its subsystem pointers, which is how identical memberships are deduplicated.

On the default hierarchy, a subtlety recorded at `include/linux/cgroup-defs.h:325-332` is that `subsys[ssid]` may point to a css attached to an ancestor rather than the cgroup the set is associated with, when a controller is not enabled at that level. The `e_cset_node` array provides the reverse mapping so that all css sets pointing at a given cgroup's css can be enumerated.

The relationship between a css set and a cgroup is many-to-many and is materialized by `struct cgrp_cset_link`. A css set may reference several cgroups because it holds one css per controller, and each controller may be attached at a different level of the tree. A cgroup may be referenced by many css sets because many distinct task groups can share the same membership. The `cgrp_links` field in `struct css_set` and the `cset_links` field in `struct cgroup` at `include/linux/cgroup-defs.h:578` are the two ends of this linkage. Migration therefore does more than swap a task's css-set pointer: it updates these cross-links, moves tasks between the `tasks` and `mg_tasks` lists, and adjusts the population counters that drive `cgroup.events`. The `nr_populated_csets` counter at `include/linux/cgroup-defs.h:262` is nonzero exactly when the cgroup has tasks, and the equivalent child counters aggregate that state down the tree. A reader debugging why a cgroup reports itself as populated should trace these link objects rather than assuming a direct task-to-cgroup pointer exists.

### 26.4.4 `struct cgroup_subsys`

`struct cgroup_subsys` is at `include/linux/cgroup-defs.h:792`. It is the controller's operation table. Its lifecycle callbacks are `css_alloc`, `css_online`, `css_offline`, `css_released`, `css_free`, `css_reset`, and `css_killed`, plus the rstat callbacks `css_rstat_flush`, `css_extra_stat_show`, and `css_local_stat_show`. Its task callbacks are `can_attach`, `cancel_attach`, `attach`, `can_fork`, `cancel_fork`, `fork`, `exit`, and `release`. The `can_attach` callback is the veto point: a migration is guaranteed to succeed once all controllers' `can_attach` checks pass, as the comment on `cgroup_migrate()` at `kernel/cgroup/cgroup.c:3085-3096` states.

The flag bits are equally important. `early_init` marks a controller whose root css must be set up before the scheduler is running. `implicit_on_dfl` marks a utility controller that is implicitly enabled on all cgroups, absent from `cgroup.controllers`, and exempt from the no-internal-process rule; the comment at `include/linux/cgroup-defs.h:819-830` describes it. `threaded` marks a controller that supports threaded mode. The `id` and `name` fields are filled automatically at boot. `dfl_cftypes` and `legacy_cftypes` point at the v2 and v1 control-file arrays; a controller with v2 support supplies `dfl_cftypes`, while one with only `legacy_cftypes` is inhibited on the default hierarchy. `depends_on` records controller dependencies.

The controller list itself is generated from `include/linux/cgroup_subsys.h`, which gates each `SUBSYS()` entry on its Kconfig symbol. `kernel/cgroup/cgroup.c:146-148` expands that header into the `cgroup_subsys[]` array of pointers. This is the authoritative place to see which controllers exist in a build.

### 26.4.5 Controller hierarchy diagram

The diagram below shows the unified v2 hierarchy in the reference build. The root holds the controllers enabled for children; each child cgroup selects a subset through `cgroup.subtree_control`. Memory and BPF device filtering are drawn as unavailable because their symbols are NOT SET.

```mermaid
flowchart TB
    ROOT["cgrp_dfl_root (cgroup v2 root)"]

    ROOT --> CP["cpu (CONFIG_CGROUP_SCHED=y)"]
    ROOT --> IO["io (CONFIG_BLK_CGROUP=y)"]
    ROOT --> PID["pids (CONFIG_CGROUP_PIDS=y)"]
    ROOT --> CPUSET["cpuset (CONFIG_CPUSETS=y)"]
    ROOT --> HUGE["hugetlb (CONFIG_CGROUP_HUGETLB=y)"]
    ROOT --> RDMA["rdma (CONFIG_CGROUP_RDMA=y)"]
    ROOT --> MISC["misc (CONFIG_CGROUP_MISC=y)"]
    ROOT --> PERF["perf_event (CONFIG_CGROUP_PERF=y)"]
    ROOT --> FRZ["freezer (core v2 functionality)"]

    ROOT --> A["/a.slice"]
    ROOT --> B["/b.slice"]

    A -->|"cgroup.subtree_control: +cpu +pids +io"| A1["/a.slice/workload"]
    A -->|"cgroup.subtree_control: +cpu +pids"| A2["/a.slice/service"]

    B -->|"cgroup.subtree_control: +io +cpuset"| B1["/b.slice/batch"]

    MEM["memory controller"]
    MEM -.->|"CONFIG_MEMCG NOT SET: absent"| ROOT
    BPF["BPF cgroup device filtering"]
    BPF -.->|"CONFIG_CGROUP_BPF NOT SET: absent on v2"| ROOT
    BW["CFS bandwidth / RT group scheduling"]
    BW -.->|"CONFIG_CFS_BANDWIDTH and CONFIG_RT_GROUP_SCHED NOT SET"| CP
```

The root is not subject to the no-internal-process rule, so it may hold tasks while distributing controllers to children. Non-root cgroups that enable domain controllers must be process-free. The dashed nodes are the controllers and policies a reader might expect from other kernels but that are absent from this reference build.

## 26.5 Cgroup initialization and task migration

### 26.5.1 Boot initialization

`cgroup_init_early()` at `kernel/cgroup/cgroup.c:6552` runs before the scheduler is fully active. It initializes the default hierarchy root, sets the `CSS_NO_REF` flag on the root's self css, points `init_task.cgroups` at `init_css_set`, walks every subsystem with `for_each_subsys()`, assigns each one its `id` and `name`, and calls `cgroup_init_subsys(ss, true)` only for controllers marked `early_init`. It also validates that each controller has `css_alloc` and `css_free` callbacks, that an `early_init` controller does not claim rstat flushing, and warns on an invalid configuration at lines 6563-6571.

`cgroup_init()` at `kernel/cgroup/cgroup.c:6591` runs later. It registers the base cgroup control files, the pressure files, and the legacy v1 base files, initializes rstat, inserts `init_css_set` into the hash table, sets up the default root, and then walks the subsystems again. For controllers that were not early-initialized it calls `cgroup_init_subsys(ss, false)`. For each enabled controller it sets the corresponding bit in `cgrp_dfl_root.subsys_mask` at line 6645, and records implicit, threaded, and default-hierarchy-inhibited controllers in the masks at lines 6647-6656. The check that an implicit controller must also be threaded is enforced by `WARN_ON()` at line 6647. This is where a controller's v2 availability is decided: a controller without `dfl_cftypes` is added to `cgrp_dfl_inhibit_ss_mask` and will not appear on the default hierarchy.

### 26.5.2 Enabling controllers and the no-internal-process rule

`cgroup_subtree_control_write()` at `kernel/cgroup/cgroup.c:3659` implements writes to `cgroup.subtree_control`. It parses a space-separated list of `+name` and `-name` tokens, building `enable` and `disable` masks for controllers that are enabled and not inhibited. Before applying an enable, it calls `cgroup_vet_subtree_control_enable()` at `kernel/cgroup/cgroup.c:3618`. That function enforces the topology rules: a cgroup must be a valid domain at line 3627, domain controllers cannot be enabled inside a threaded subtree at lines 3634-3637, and, most importantly, controllers cannot be enabled for a cgroup that has tasks at lines 3649-3651. The comment states the reason: child cgroups must not compete with the parent's own tasks. This is the no-internal-process rule in source form.

The practical consequence is that a container tree needs a leaf-only structure for domain controllers: tasks live in cgroups that do not enable controllers for children, while "inner" cgroups exist only to distribute controllers downward. Threaded controllers relax this rule inside a threaded subtree, which is why `cgroup_vet_subtree_control_enable()` returns success for a thread root or threaded cgroup at lines 3642-3645.

Delegation is the other half of controller enablement. A cgroup may be delegated to an unprivileged user by changing ownership of its kernfs directory, after which that user may write `cgroup.procs`, `cgroup.threads`, and `cgroup.subtree_control` within the delegated subtree. The kernel enforces that a delegate cannot move a task out of the subtree or gain more privileges than the delegation granted: `cgroup_attach_permissions()` at `kernel/cgroup/cgroup.c:5507` delegates to `cgroup_procs_write_permission()` and `cgroup_migrate_vet_dst()`. `cgroup_procs_write_permission()` at line 5476 compares the source and destination cgroups against the common ancestor and checks the file's credentials, while `cgroup_may_write()` at line 5460 additionally rejects writes that would move a task across a filesystem boundary into a cgroup the writer cannot control. The `CFTYPE_NS_DELEGATABLE` flag seen in the memory controller files at `mm/memcontrol.c` marks the individual control files that a delegate may write. In the reference build, delegation interacts with a limitation: because `CONFIG_USER_NS` is NOT SET, there is no user namespace in which an unprivileged container root could act as the delegated owner, so practical delegation here is limited to host configurations that use other credential mechanisms.

### 26.5.3 Migrating a task

The `cgroup.procs` write path is the common way user space moves a task. `cgroup_procs_write_start()` at `kernel/cgroup/cgroup.c:3158` parses the PID from the buffer, looks the task up with `find_task_by_vpid()` for a nonzero PID or uses `current` for zero, and for a thread-group write substitutes the group leader. It rejects kernel threads marked `no_cgroup_migration` or `PF_NO_SETAFFINITY` at lines 3181-3185, because moving such a thread into a cpuset or a cgroup without realtime runtime could trap it.

`__cgroup_procs_write()` at `kernel/cgroup/cgroup.c:5528` is the kernel-internal implementation behind both `cgroup.procs` and `cgroup.threads`. It locks the destination cgroup, resolves the task, finds the source cgroup with `task_cgroup_from_root()`, checks delegation permissions with `cgroup_attach_permissions()` using credentials from file open to prevent inherited-file-descriptor attacks, and calls `cgroup_attach_task()` at line 5563. `cgroup_procs_write()` at line 5573 passes `threadgroup = true`, while `cgroup_threads_write()` at line 5583 passes `false`, which is the entire difference between moving a process and moving a single thread.

`cgroup_attach_task()` at `kernel/cgroup/cgroup.c:3128` orchestrates the move. It walks the target thread group under `css_set_lock`, calls `cgroup_migrate_add_src()` for each task's css set, then calls `cgroup_migrate_prepare_dst()` to build destination css sets, `cgroup_migrate()` to perform the move, and `cgroup_migrate_finish()` to release the migration context. `cgroup_migrate()` at `kernel/cgroup/cgroup.c:3098` gathers the tasks under an RCU critical section provided by `spin_lock_irq()` and calls `cgroup_migrate_execute()`.

The two-phase design is the key insight. `cgroup_migrate_prepare_dst()` can fail before anything moves, and once `can_attach()` checks have passed the migration is guaranteed to succeed. Allocating destination css sets before moving any task avoids a partial migration where some threads of a process land in the new cgroup and others remain behind — a state that would break the thread-group invariant that controllers rely on.

The source side is prepared by `cgroup_migrate_add_src()` at `kernel/cgroup/cgroup.c:2984`, which records each source css set in the migration context, while `cgroup_migrate_vet_dst()` at line 2903 enforces the no-internal-process rule on the destination. If any controller vetoes the move, `cgroup_migrate_execute()` at line 2741 calls each controller's `cancel_attach` callback to unwind and no task moves. The destination side is prepared by `cgroup_migrate_prepare_dst()` at line 3031, which computes or allocates the destination css set and links it. `cgroup_migrate_execute()` then performs the actual move: for each affected task it calls `css_set_move_task()` to transfer the task between css sets, runs each controller's `can_attach` and `attach` callbacks at the appropriate points, and updates the rstat and population state. `cgroup_migrate_finish()` at line 2939 releases the migration context in both success and failure paths. The locking is deliberate. Source enumeration and destination preparation happen under `css_set_lock` and `cgroup_mutex` respectively, while the actual per-thread iteration in `cgroup_migrate()` runs under `spin_lock_irq()` so that the implicit RCU critical section keeps tasks alive while the snapshot is taken. Permission checks use `cgroup_attach_permissions()` at `kernel/cgroup/cgroup.c:5507`, which in turn calls `cgroup_procs_write_permission()` at line 5476, `cgroup_migrate_vet_dst()` at line 2903, and `cgroup_may_write()` at line 5460 to enforce delegation boundaries. A controller's `attach` callback is where it rewrites controller-specific state — for example, where the memory controller would move a task's charge domain — and the `fork` callback at `include/linux/cgroup-defs.h:812` is the equivalent hook for a new task born into an existing css set.

### 26.5.4 Threads, cgroup.kill, and events

`cgroup.threads` allows a process to be split across cgroups at thread granularity, which is meaningful for threaded controllers. The write path shares `__cgroup_procs_write()` with `cgroup.procs`, differing only in the `threadgroup` argument. cgroup v2 also provides `cgroup.kill`, implemented by `cgroup_kill_write()` at `kernel/cgroup/cgroup.c:4363` through `__cgroup_kill()` at line 4326, which sends a fatal signal to every task in a cgroup and its descendants. The `kill_seq` field in `struct cgroup` at `include/linux/cgroup-defs.h:534` serializes these operations. `cgroup_events_show()` at `kernel/cgroup/cgroup.c:3934` exposes the populated and frozen state so that supervisors can watch cgroup emptiness without polling the task list.

The read side of the cgroup interface is built on the same objects. `cgroup_procs_show()` at `kernel/cgroup/cgroup.c:5454` walks the css sets linked to a cgroup and emits the task IDs, while `cgroup_procs_next()` at line 5400 advances the sequence-file iterator. For a delegated subtree, the namespace in which the PIDs are reported is the reader's PID namespace, not the host's: `proc_cgroup_show()` at `kernel/cgroup/cgroup.c:6785` renders `/proc/PID/cgroup` paths relative to the reader's cgroup namespace root, which is why the cgroup namespace and PID namespace are often created together in a container. The statistic files are different again: they read the per-CPU rstat deltas accumulated in `struct cgroup_subsys_state.rstat_cpu`, flush them up the hierarchy on demand, and present the aggregated value. This is why reading a controller statistic is more expensive than reading a cached counter but still cheaper than summing every task every time. The rstat flush is driven by `mem_cgroup_css_rstat_flush` for the memory controller and by the corresponding callback in each other controller's `struct cgroup_subsys` operation table.

## 26.6 Resource control concepts

### 26.6.1 Resource distribution models

Under "Resource Distribution Models" in `Documentation/admin-guide/cgroup-v2.rst`, cgroup v2 defines four models, and these are the vocabulary for reading any controller's files. **Weights** distribute a resource among the children that can currently use it in proportion to their weights and are work-conserving; `cpu.weight` is the documentation's example. **Limits** cap a child at a configured amount and may be over-committed across siblings; `io.max` is the example. **Protections** shield a cgroup up to a configured level as long as all ancestors stay below their own protected levels, and may be hard guarantees or best-effort soft boundaries; `memory.low` is the documented example and `memory.min` is its hard-guarantee form. **Allocations** exclusively set aside a finite amount of a non-over-committable resource, so invalid configurations and process migrations can be rejected; `cpu.rt.max` is the example. In the reference `x86_64_defconfig` only the active examples apply: `cpu.weight` is live under `CONFIG_CGROUP_SCHED=y` and `CONFIG_FAIR_GROUP_SCHED`, and `io.max` under `CONFIG_BLK_CGROUP=y`. The `memory.*` examples are gated off because `CONFIG_MEMCG` is NOT SET, and the quota-based `cpu.max` and `cpu.rt.max` examples are gated off because `CONFIG_CFS_BANDWIDTH` and `CONFIG_RT_GROUP_SCHED` are NOT SET; they are documented models, not live files in this build.

The models differ in failure behavior and in which configurations are legal. Weights and Limits can be over-committed and generally slow a consumer rather than failing an operation: a small weight or a tight `io.max` reduces throughput without causing an error. Protections push reclaim pressure onto ancestors when a protected amount cannot be met, which is why `memory.low` and `memory.min` need care — but those files exist only when `CONFIG_MEMCG` is enabled, which is NOT SET here. Allocations cannot be over-committed, so the kernel rejects configurations that would exceed the finite resource and may refuse a task migration that would leave a cgroup without an allocation; `cpu.rt.max` is the documented example and is gated off by the absent `CONFIG_RT_GROUP_SCHED`.

### 26.6.2 The CPU controller

`struct cgroup_subsys cpu_cgrp_subsys` is defined at `kernel/sched/core.c:10616` and is compiled when `CONFIG_CGROUP_SCHED=y`. With `CONFIG_FAIR_GROUP_SCHED` enabled by default from `CONFIG_CGROUP_SCHED`, the CPU scheduler builds a hierarchy of scheduling entities for cgroups under `struct cfs_rq`, and CPU weight is distributed across sibling cgroups. The runqueue and CFS machinery are owned by [Chapter 5, Scheduling](05-scheduling.md); this chapter owns only the cgroup-facing controller behavior.

Two familiar CPU features are absent from the reference build. `CONFIG_CFS_BANDWIDTH` is `default n` at `init/Kconfig:970-981`, absent from the defconfig, and has no `select` chain, so the `cpu.max` quota mechanism is not compiled in. `CONFIG_RT_GROUP_SCHED` is `default n` at `init/Kconfig:982-992` and also absent, so real-time tasks are not divided into cgroup bandwidth pools. `CONFIG_SCHED_AUTOGROUP` is a selected-only helper at `init/Kconfig:1300-1311` and is not set. A reader should therefore not assume that a cgroup can be given a CPU quota in this build: the weight-based distribution exists, but the quota-based throttle does not.

`CONFIG_CGROUP_CPUACCT=y` at `arch/x86/configs/x86_64_defconfig:23` adds the `cpuacct` subsystem, defined at `kernel/sched/cpuacct.c:360`. Its operation table has only `legacy_cftypes` and no `dfl_cftypes`, so it is inhibited on the default hierarchy and serves legacy v1 mounts. CPU accounting in v2 is folded into the core `cpu.stat` files rather than a separate controller.

### 26.6.3 The I/O controller

`CONFIG_BLK_CGROUP=y` at line 15 compiles the generic block I/O controller. `struct cgroup_subsys io_cgrp_subsys` is at `block/blk-cgroup.c:1546`. The reference build additionally sets `CONFIG_BLK_CGROUP_IOLATENCY`, `CONFIG_BLK_CGROUP_IOCOST`, and `CONFIG_BLK_CGROUP_IOPRIO` at lines 58-60, which enable latency-based cost emulation, the `io.cost` model, and per-cgroup I/O priority. The `io` controller supports both proportional weights and absolute limits, mapping to the weight and limit distribution models described above. Block-layer request handling is owned by [Chapter 20, Block layer](20-block-layer.md); this chapter owns only the cgroup accounting and policy attachment.

### 26.6.4 The other compiled controllers

The remaining controllers in the reference build are compiled from their Kconfig gates in `include/linux/cgroup_subsys.h`:

- `cpuset` from `CONFIG_CPUSETS=y` constrains which CPUs and NUMA nodes a cgroup may use and is tightly coupled to scheduler placement; [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md) owns the memory-policy side.
- `pids` from `CONFIG_CGROUP_PIDS=y`, with `struct cgroup_subsys pids_cgrp_subsys` at `kernel/cgroup/pids.c:454`, limits the number of tasks with a hard ceiling enforced by its `can_fork` callback at fork time, so exceeding `pids.max` makes `fork()` fail.
- `hugetlb` from `CONFIG_CGROUP_HUGETLB=y` limits hugepage consumption.
- `rdma` from `CONFIG_CGROUP_RDMA=y` limits RDMA resources.
- `misc` from `CONFIG_CGROUP_MISC=y` limits miscellaneous scalar host resources.
- `perf_event` from `CONFIG_CGROUP_PERF=y` scopes performance events to cgroups.
- `freezer` from `CONFIG_CGROUP_FREEZER=y` is special: in v2 freezing is core functionality in `kernel/cgroup/freezer.c`, while `kernel/cgroup/legacy_freezer.c` provides the v1 `struct cgroup_subsys freezer_cgrp_subsys` with only `legacy_cftypes`.

`CONFIG_CGROUP_DEVICE=y` at line 22 compiles `security/device_cgroup.c`, whose `devices_cgrp_subsys` operation table at `security/device_cgroup.c:809` has only `legacy_cftypes` at line 814. In cgroup v2, device filtering is implemented through BPF programs: `security/device_cgroup.c:856` calls `BPF_CGROUP_RUN_PROG_DEVICE_CGROUP()` under a guard that includes `CONFIG_CGROUP_BPF`. Because `CONFIG_CGROUP_BPF` is NOT SET in the reference build, v2 device filtering is not active. `CONFIG_BPF` itself is enabled by `select` from `CONFIG_NET` at `net/Kconfig:10`, but the cgroup attachment option is a separate, defaultless symbol absent from the defconfig. A reader must not describe cgroup v2 device allow/deny lists as working in this build.

`CONFIG_CGROUP_DEBUG=y` at line 26 compiles a debug controller that `include/linux/cgroup_subsys.h` explicitly marks as not supported on the default hierarchy. `CONFIG_CGROUP_NET_PRIO=y` at line 117 and the absent `CONFIG_CGROUP_NET_CLASSID` are v1-oriented network controllers; the net priority controller is compiled but is not a v2 unified-hierarchy controller. The legacy v1 source `kernel/cgroup/cgroup-v1.c` remains compiled at `kernel/cgroup/Makefile:2` for v1 mounts, but the v2 model is the subject of this chapter.

### 26.6.5 Memory cgroup architecture

This chapter owns the memory controller even though it is not compiled in the reference build. `CONFIG_MEMCG` is a defaultless bool at `init/Kconfig:881-890`, absent from the defconfig, and is not selected by any Kconfig symbol. Understanding its architecture is still necessary because chapter 16 consumes it and because most production kernels enable it.

`struct mem_cgroup` is at `include/linux/memcontrol.h:197`. Its first field is `struct cgroup_subsys_state css`, which is the embedding that lets the cgroup core treat it as a controller state. The accounted resources are `struct page_counter memory` for resident memory and a union of `struct page_counter swap` for v2 and `memsw` for v1 at lines 201-207. The structure is organized into explicit cacheline groups: `memcg_write_hot` holds `memory_events[]` and `memory_events_local[]` at line 223, `vmpressure`, and `high_work` at line 236, which are written on charge, reclaim, and socket paths; `memcg_cold` holds `vmstats` at line 319, peak watchers, and, under `CONFIG_CGROUP_WRITEBACK`, `cgwb_list` and `struct wb_domain cgwb_domain` at line 261; and `memcg_read_mostly` holds `private_id_objcg` and `private_id` at lines 327-329 and `oom_group` at line 336. `CONFIG_CGROUP_WRITEBACK` is NOT SET here because it depends on `MEMCG && BLK_CGROUP` and `MEMCG` is absent, so cgroup writeback is not active. Under `CONFIG_MEMCG_V1` there are additional legacy counters and thresholds, also absent.

`mem_cgroup_css_online()` at `mm/memcontrol.c:4391` is the online callback. It calls `memcg_online_kmem()`, allocates shrinker information so the memcg is visible to `expand_shrinker_info()`, allocates a per-node `obj_cgroup` for each NUMA node's `memcg->nodeinfo[nid]`, queues the statistics flush work for the root, and calls `lru_gen_online_memcg()` for the multi-generational LRU. It then pins `memcg->private_id_objcg` with the css reference and publishes that object in the `mem_cgroup_private_ids` xarray (`mm/memcontrol.c:4086`) with `xa_store()` at line 4441. The comment at lines 4433-4440 explains why publication happens last: the workingset code relies on the cgroup tree linkage, so the memcg must be fully online before ID lookup succeeds. On failure it rolls back the per-node objcgs, shrinker, and kmem state.

`struct cgroup_subsys memory_cgrp_subsys` is at `mm/memcontrol.c:5298`. Its callbacks are `mem_cgroup_css_alloc`, `mem_cgroup_css_online`, `mem_cgroup_css_offline`, `mem_cgroup_css_released`, `mem_cgroup_css_free`, `mem_cgroup_css_reset`, and `mem_cgroup_css_rstat_flush`, plus the task callbacks `mem_cgroup_attach`, `mem_cgroup_fork`, and `mem_cgroup_exit`. Its `dfl_cftypes` is the `memory_files` array; v1 files are present only under `CONFIG_MEMCG_V1`. `early_init` is zero at line 5314, so the memory controller is initialized in the non-early phase of `cgroup_init()`.

Charging and protection are the two core behaviors. A page charged to a memcg is accounted in its `page_counter memory`, and hierarchical counters aggregate charges up the parent chain. `page_counter_init()` at `include/linux/page_counter.h` initializes a counter with a pointer to its parent, which is what makes the aggregation structural rather than a matter of repeated summation at read time. The counter tracks the current usage, the configured maximum, and the high-water mark; a charge that would exceed the maximum returns false and drives the allocation path into reclaim and possibly the OOM killer. In 7.4 the old separate memcg ID structure is gone: the public 64-bit `mem_cgroup_id()` at `include/linux/memcontrol.h:853` simply returns `cgroup_id(memcg->css.cgroup)`, while the short `private_id` integer and its `private_id_objcg` at `include/linux/memcontrol.h:327-329` are what identify objects that outlive the cgroup. `mem_cgroup_private_id()` at line 845 and `mem_cgroup_from_private_id()` at line 850 resolve that ID through the `mem_cgroup_private_ids` xarray, so a charged object such as a swap entry or an inode records a small ID rather than a pointer to a potentially freed memcg.

Protection is computed by `mem_cgroup_calculate_protection()` at `mm/memcontrol.c:5317`, which calls `page_counter_calculate_protection()` with a recursive-protection flag taken from the root's `CGRP_ROOT_MEMORY_RECURSIVE_PROT` flag. The function warns that it is not stateless and must be used in a top-down tree iteration; `mem_cgroup_calculate_protection_path()` at line 5341 provides a path walk for isolated queries. This is the source of the `memory.min`, `memory.low`, `memory.high`, and `memory.max` behavior that chapter 16's `memcg_low_reclaim` and `memcg_low_skipped` scan flags consume. `memory.min` is a hard reservation that cannot be reclaimed from descendants; `memory.low` is a best-effort protection that is yielded when the whole tree is under pressure; `memory.high` is a throttling target that slows chargers before the hard limit is reached; and `memory.max` is the hard ceiling. The `mem_cgroup_calculate_protection()` result is cached on the cgroup during the top-down walk, which is why the function cannot be called for an isolated query. Reclaim's per-memcg `struct lruvec` and the `shrink_node_memcgs()` walk are owned by [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md); this chapter owns the controller and its accounting objects.

The OOM behavior is another part of the owned architecture. The `oom_group` field at `include/linux/memcontrol.h:336` implements `memory.oom.group`, which when set makes the OOM killer treat the cgroup as one unit: killing one task kills all eligible tasks in the cgroup. The `memory_events[]` and `memory_events_local[]` arrays at line 223 count `oom`, `oom_kill`, `max`, `high`, and swap events, with the local variant excluding descendants. The `high_work` work item at line 236 handles asynchronous notification when usage crosses `memory.high`. None of this is compiled in the reference build because `CONFIG_MEMCG` is NOT SET, but it is the architecture that chapter 16's cgroup branches are written against and that production kernels with the option enabled expose.

One legacy difference is worth stating explicitly. The old cgroup v1 memory soft-limit machinery — the soft-limit tree and its reclamation pass — is gone from the memory controller. In 7.4 the `memory.soft_limit_in_bytes` control file survives only as a deprecated no-op in `mm/memcontrol-v1.c`: `mem_cgroup_soft_limit_write()` at line 1556 parses the input and logs a `pr_warn_once()` saying that writing any value has no effect, while `mem_cgroup_soft_limit_read()` at line 1540 returns `(u64)PAGE_COUNTER_MAX * PAGE_SIZE`. The file is registered in the v1 `mem_cgroup_legacy_files` array at line 2046 under `CONFIG_MEMCG_V1`; v2 has no soft-limit control file at all, using `memory.low` for best-effort protection instead.

### 26.6.6 Controllers and features absent in the reference build

It is worth stating the negative set plainly. The reference `x86_64_defconfig` does **not** include: `CONFIG_MEMCG`, so no memory controller, no cgroup writeback, and no hierarchical memory protection; `CONFIG_CGROUP_BPF`, so no cgroup-attached BPF programs and no v2 device filtering; `CONFIG_CFS_BANDWIDTH`, so no CPU quota throttling; `CONFIG_RT_GROUP_SCHED`, so no realtime group bandwidth division; and `CONFIG_USER_NS`, so no unprivileged user namespace creation. `CONFIG_CGROUP_WRITEBACK`, `CONFIG_SCHED_AUTOGROUP`, `CONFIG_CGROUP_NET_CLASSID`, `CONFIG_CGROUP_DMEM`, and `CONFIG_MEMCG_V1` are also absent. The `memory`, `dmem`, and `net_cls` entries in `include/linux/cgroup_subsys.h` are compiled out entirely. When describing a feature in this chapter, the configuration state determines whether it is an active behavior or a gated mechanism; section 26.9 records each state with evidence.

## 26.7 Containers as an assembly of primitives

A container is not a kernel object. It is a user-space construction assembled from the primitives this chapter owns plus policy primitives owned elsewhere. A runtime that starts a container typically performs the following sequence, each step of which maps to a kernel mechanism already described.

First it creates a cgroup subtree for the container and enables a subset of controllers on it through `cgroup.subtree_control`, respecting the no-internal-process rule by keeping tasks in leaf cgroups. It writes the container's initial PID into the leaf cgroup's `cgroup.procs`, which drives the `cgroup_attach_task()` migration path. Second it calls `clone()` or `unshare()` with a set of namespace flags: `CLONE_NEWUTS` for a private host name, `CLONE_NEWNS` for a private mount tree, `CLONE_NEWNET` for a private network stack, `CLONE_NEWIPC` for private IPC objects, `CLONE_NEWPID` so the container's children are re-parented to a namespace-local init, `CLONE_NEWCGROUP` so the container sees its cgroup as the root, and `CLONE_NEWTIME` for shifted clocks. `create_new_namespaces()` builds the fresh `struct nsproxy`, and each copy helper either duplicates or shares its object. Third it installs a seccomp filter and drops capabilities, which are the owned subjects of [Chapter 6, System calls and entry](06-system-calls-and-entry.md) and [Chapter 27, Security and hardening](27-security-and-hardening.md).

The reference build limits this assembly. Without `CONFIG_USER_NS`, the runtime cannot give the container a user namespace in which its root is a mapped unprivileged host user; namespace creation therefore requires `CAP_SYS_ADMIN` in the initial user namespace. Without `CONFIG_MEMCG`, the container cannot be bounded by a memory cgroup limit, so a runaway container can exhaust host memory and invoke global reclaim. Without `CONFIG_CGROUP_BPF`, it cannot use v2 device filtering to restrict device access. Without `CONFIG_CFS_BANDWIDTH`, it can distribute CPU by weight but cannot impose a hard CPU quota. These are configuration facts, not implementation gaps in the mechanisms: the namespace and cgroup core described here is the same in kernels that enable those options.

This assembly view also clarifies the boundaries. IPC namespace internals are in [Chapter 8, Interprocess communication](08-interprocess-communication.md); mount semantics are in [Chapter 18, Virtual filesystem](18-virtual-filesystem.md); the scheduling entities behind CPU weights are in [Chapter 5, Scheduling](05-scheduling.md); the reclaim path behind a memory limit is in [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md); and seccomp is in [Chapter 6, System calls and entry](06-system-calls-and-entry.md). This chapter provides the shared vocabulary and the two core object models, not a re-derivation of each consumer.

## 26.8 Interactions with other subsystems

The task model is the foundation. [Chapter 4, Processes and threads](04-processes-and-threads.md) owns `struct task_struct` and the fork path; this chapter consumes the `nsproxy` and `cgroups` fields it installs. PID allocation inside a PID namespace is a task-model operation with a namespace-scoped IDR; this chapter explains the namespace, chapter 4 explains the allocation. Signal delivery across a PID namespace, including the namespace init acting as `child_reaper`, is a [Chapter 7, Signals](07-signals.md) subject.

The scheduler and memory managers are the principal consumers of cgroups. [Chapter 5, Scheduling](05-scheduling.md) links here for CPU controller bandwidth and cpuset interaction; this chapter does not re-derive runqueue selection. [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md) links here for the memory controller; this chapter does not re-derive the LRU walk. NUMA placement in [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md) intersects with the cpuset controller at the task-placement boundary.

VFS and block layers supply the objects that the mount and I/O controllers act on. [Chapter 18, Virtual filesystem](18-virtual-filesystem.md) owns the mount tree that `copy_mnt_ns()` duplicates. [Chapter 20, Block layer](20-block-layer.md) owns request handling that the `io` controller throttles. [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md) owns writeback, which cgroup writeback would extend when `CONFIG_CGROUP_WRITEBACK` is enabled.

Security and observability are adjacent. [Chapter 6, System calls and entry](06-system-calls-and-entry.md) owns seccomp, which complements namespace isolation. [Chapter 27, Security and hardening](27-security-and-hardening.md) owns capabilities, LSM, and user-namespace security policy. [Chapter 28, Tracing and observability](28-tracing-and-observability.md) owns the tracepoints that cgroup migrations and controller events emit; this chapter names them only where they appear in the control flow.

The negative interactions are as important as the positive ones. This chapter does not explain how a Unix socket is looked up in an IPC namespace, how a page is reclaimed under a memory limit, how a filesystem mount propagates across a peer group, how a seccomp filter ranks actions, or how a scheduler entity is picked. Each of those mechanisms has another owning chapter or official documentation. The organization keeps one authoritative definition per mechanism and links everything else to it.

That rule is especially useful for the two primitives in this chapter. A reader who wants to know how a private IPC identifier resolves to an object should follow the IPC chapter, not search here for the ID allocator. A reader who wants to know how a cgroup's pages are reclaimed under pressure should follow the reclaim chapter, not search here for the LRU walk. What this chapter supplies is the shared spine: the `struct nsproxy` that gathers a task's namespaces, the `struct css_set` that gathers its cgroup memberships, and the control paths that create, switch, and migrate them. Once those are understood, the linked chapters become easier to read, because each can be seen as the internal implementation of one namespace or one controller rather than an unrelated mechanism.

## 26.9 Configuration labels and reference states

| Symbol | State in the reference x86_64 build | Evidence |
| --- | --- | --- |
| `CONFIG_NAMESPACES` | enabled by `default !EXPERT` | `init/Kconfig:1206-1217`; `EXPERT` absent from defconfig; `MULTIUSER` `default y` at `init/Kconfig:1573-1576` |
| `CONFIG_UTS_NS` | enabled by `default y` | `init/Kconfig:1218-1224` |
| `CONFIG_TIME_NS` | enabled by `default y` | `init/Kconfig:1225-1231`; `CONFIG_TIME_NS_VDSO` at `init/Kconfig:1232-1233` depends on `GENERIC_GETTIMEOFDAY` selected at `arch/x86/Kconfig:183` |
| `CONFIG_IPC_NS` | enabled by `default y` | `init/Kconfig:1235-1242`; `CONFIG_SYSVIPC=y` and `CONFIG_POSIX_MQUEUE=y` at defconfig:2-3 |
| `CONFIG_PID_NS` | enabled by `default y` | `init/Kconfig:1268-1275` |
| `CONFIG_NET_NS` | enabled by `default y` | `init/Kconfig:1276-1285`; `CONFIG_NET=y` at defconfig:63 |
| `CONFIG_USER_NS` | NOT SET | `default n` at `init/Kconfig:1243-1256`; absent from defconfig; no `select USER_NS` |
| Mount namespace | no standalone symbol | no `CONFIG_MNT_NS` exists in 7.4 |
| Cgroup namespace | no standalone symbol | `namespace.o` unconditional under `CONFIG_CGROUPS` at `kernel/cgroup/Makefile:2` |
| `CONFIG_CGROUPS` | `=y` | defconfig:14; Kconfig at `init/Kconfig:852-867` |
| `CONFIG_BLK_CGROUP` | `=y` | defconfig:15 |
| `CONFIG_BLK_CGROUP_IOLATENCY` | `=y` | defconfig:58 |
| `CONFIG_BLK_CGROUP_IOCOST` | `=y` | defconfig:59 |
| `CONFIG_BLK_CGROUP_IOPRIO` | `=y` | defconfig:60 |
| `CONFIG_CGROUP_SCHED` | `=y` | defconfig:16 |
| `CONFIG_FAIR_GROUP_SCHED` | enabled by `default CGROUP_SCHED` | `init/Kconfig:964-969`; `CONFIG_CGROUP_SCHED=y` |
| `CONFIG_CFS_BANDWIDTH` | NOT SET | `default n` at `init/Kconfig:970-981`; absent from defconfig; no `select` |
| `CONFIG_RT_GROUP_SCHED` | NOT SET | `default n` at `init/Kconfig:982-992`; absent from defconfig |
| `CONFIG_CGROUP_PIDS` | `=y` | defconfig:17 |
| `CONFIG_CGROUP_RDMA` | `=y` | defconfig:18 |
| `CONFIG_CGROUP_FREEZER` | `=y` | defconfig:19 |
| `CONFIG_CGROUP_HUGETLB` | `=y` | defconfig:20 |
| `CONFIG_CPUSETS` | `=y` | defconfig:21 |
| `CONFIG_CGROUP_DEVICE` | `=y` | defconfig:22 |
| `CONFIG_CGROUP_CPUACCT` | `=y` | defconfig:23 |
| `CONFIG_CGROUP_PERF` | `=y` | defconfig:24 |
| `CONFIG_CGROUP_MISC` | `=y` | defconfig:25 |
| `CONFIG_CGROUP_DEBUG` | `=y` | defconfig:26 |
| `CONFIG_CGROUP_NET_PRIO` | `=y` | defconfig:117 |
| `CONFIG_CGROUP_NET_CLASSID` | NOT SET | defaultless bool at `net/Kconfig:341-348`; absent from defconfig |
| `CONFIG_MEMCG` | NOT SET | defaultless bool at `init/Kconfig:881-890`; absent from defconfig; no `select MEMCG` |
| `CONFIG_CGROUP_WRITEBACK` | NOT SET | `default y` but `depends on MEMCG && BLK_CGROUP` at `init/Kconfig:944-948`; `MEMCG` absent |
| `CONFIG_CGROUP_BPF` | NOT SET | defaultless bool at `init/Kconfig:1161-1173`; absent from defconfig; no `select` |
| `CONFIG_BPF` | enabled by `select` | `net/Kconfig:10` selected by `CONFIG_NET=y`; `kernel/bpf/Kconfig:4-6` |
| `CONFIG_SCHED_AUTOGROUP` | NOT SET | selected-only helper at `init/Kconfig:1300-1311`; absent from defconfig |

The table resolves the active set. Namespace support is on for UTS, time, IPC, PID, mount, network, and cgroup namespaces; user namespaces are off. The cgroup v2 core is on with CPU weight scheduling, the I/O controller, pids, cpuset, hugetlb, RDMA, misc, perf_event, freezer, debug, and net_prio compiled. Memory cgroups, cgroup writeback, cgroup-attached BPF and v2 device filtering, CPU bandwidth throttling, realtime group scheduling, and user namespaces are not active in this build. Several rows need precise wording: `CONFIG_NAMESPACES`, `CONFIG_UTS_NS`, `CONFIG_TIME_NS`, `CONFIG_IPC_NS`, `CONFIG_PID_NS`, `CONFIG_NET_NS`, and `CONFIG_FAIR_GROUP_SCHED` are enabled by Kconfig defaults rather than literal defconfig lines; `CONFIG_CGROUP_WRITEBACK` has a `default y` that is defeated by its dependency on an absent `MEMCG`; and `CONFIG_BPF` is enabled by select while `CONFIG_CGROUP_BPF` is a separate defaultless option that is not selected. A configuration table describes what is built and what the defaults are; a boot parameter or a different defconfig can change runtime behavior.

## 26.10 Further reading

- `Documentation/admin-guide/cgroup-v2.rst` — the canonical v2 interface, including mounting, delegation, resource distribution models, and the controller file reference.
- `Documentation/admin-guide/namespaces/index.rst` — the overview of namespace support and the framework that manages namespace types.
- `Documentation/admin-guide/namespaces/resource-control.rst` — the rationale for pairing user namespaces with memory cgroups, relevant when `CONFIG_USER_NS` and `CONFIG_MEMCG` are enabled in other builds.
- `Documentation/admin-guide/namespaces/compatibility-list.rst` — which namespace types support which operations.
- `Documentation/admin-guide/cgroup-v1/index.rst` — the legacy v1 interface, retained for readers maintaining older deployments; the v1 control path is `kernel/cgroup/cgroup-v1.c`.
- `include/linux/nsproxy.h`, `kernel/nsproxy.c`, `include/linux/cgroup-defs.h`, `kernel/cgroup/cgroup.c`, `kernel/cgroup/namespace.c`, `mm/memcontrol.c`, and `include/linux/memcontrol.h` — the source anchors used throughout this chapter.
