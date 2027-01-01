# Chapter 17: NUMA and memory policy

This chapter gives a source-verified, code-level account of Non-Uniform Memory Access on x86-64 in Linux 7.4: how firmware and CPUID are turned into node and CPU topology, how automatic NUMA balancing observes access patterns, how `mempolicy` and its syscalls override placement, and how memory tiers classify heterogeneous memory.

Validated against: Linux 7.4 (x86_64)

## 17.1 The hardware fact that software cannot hide

A cache-coherent NUMA machine presents one address space, but it does not present one cost curve. A CPU can usually read every physical address, yet a load that stays within the memory controller attached to its own socket or die is typically faster and consumes less interconnect bandwidth than a load that crosses a link to another node. The kernel therefore cannot treat physical memory as a single uniform pool without leaving performance on the table. The source tree names the abstraction in `Documentation/mm/numa.rst`: hardware cells become software nodes, each node may contain CPUs, memory, or both, and the distance between nodes is represented by a matrix. In 7.4, node identity is an integer used by `struct pglist_data`, by zonelists, by scheduler statistics, by memory policy, and by memory-tier bookkeeping.

The problem is not merely latency. Contemporary x86-64 systems can attach several classes of memory to the same coherent fabric: ordinary DRAM, high-bandwidth memory, persistent memory, or CXL-attached memory. Two nodes may be far apart, yet one may also be intrinsically slower or narrower than the other. Classic NUMA asks "which node is closest?"; tiered memory asks "which class of memory is fastest, and which node is the best target for cold data when pressure rises?" Linux 7.4 separates the two ideas. NUMA distance remains a relational property of the machine; memory tier is an ordering of performance classes expressed as an abstract distance. The node descriptor carries both: `struct pglist_data` owns zones and zonelists, while its `memtier` pointer, at `include/linux/mmzone.h:1618`, connects the node to the tier machinery.

This chapter builds on the node and zone foundations from [Chapter 13, Physical memory management](13-physical-memory.md). It does not re-derive the buddy allocator or the zone watermark rules. Instead it asks where the node numbers come from, how a task or VMA picks a node, how the kernel notices that a task and its pages have drifted apart, and how reclaim hands cold pages to a lower tier. Those are placement and classification questions; the mechanics of shrinking an LRU and swapping an anonymous folio remain in [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md).

### 17.1.1 Why enumeration is a two-sided problem

On x86-64, CPU topology and memory topology are discovered from different descriptions and then joined. CPUID describes the APIC-ID bit fields that encode thread, core, module, tile, die, die-group, and package levels. ACPI MADT describes processors with APIC IDs and ACPI IDs. ACPI SRAT describes proximity domains, maps processor APIC IDs to those domains, and attaches physical address ranges to them. ACPI SLIT supplies the distance matrix. The kernel must reconcile these views because a CPUID package or die is not a Linux NUMA node. A package may contain several dies with different memory latencies; a memory-only node may have no CPUs at all; a CPU in a memoryless domain may be assigned to the nearest node that has memory. The kernel's canonical names are therefore node IDs, not package IDs and not die IDs.

The CPU side is implemented in `arch/x86/kernel/cpu/topology.c`, `arch/x86/kernel/cpu/topology_common.c`, `arch/x86/kernel/cpu/topology_ext.c`, and `arch/x86/kernel/cpu/topology_amd.c`. The comment at the top of `arch/x86/kernel/cpu/topology.c:5-22` states the unified domain model: `[PACKAGE][DIEGRP][DIE][TILE][MODULE][CORE][THREAD]`, with zero-bit domains still represented conceptually. `enum x86_topology_domains` at `arch/x86/include/asm/topology.h:106` lists exactly those levels. `struct x86_topology_system` at `arch/x86/include/asm/topology.h:123` holds `dom_shifts[]` and `dom_size[]`, and `struct topo_scan` at `arch/x86/kernel/cpu/topology.h:5` carries the per-CPU scan state: `dom_shifts`, `dom_ncpus`, `ebx1_nproc_shift`, `amd_nodes_per_pkg`, and `amd_node_id`.

The memory side begins in `arch/x86/mm/numa.c`. `x86_numa_init()` at `arch/x86/mm/numa.c:232` tries ACPI, then the legacy AMD path, then device-tree NUMA when ACPI is disabled, and finally a dummy single-node configuration. `numa_init()` at `arch/x86/mm/numa.c:174` clears the APIC-to-node array, calls `numa_memblks_init()`, registers nodes with `numa_register_nodes()`, and repairs CPU-to-node assignments that point at offline nodes. `setup_node_to_cpumask_map()` at `arch/x86/mm/numa.c:110` allocates `node_to_cpumask_map[]`; `init_cpu_to_node()` at `arch/x86/mm/numa.c:295` later writes the early per-CPU `x86_cpu_to_node_map` from `numa_cpu_node()`, which reads `__apicid_to_node[]`.

Why not simply trust firmware? The code shows why. SRAT entries may be disabled, malformed, or ordered differently from MADT. `acpi_numa_x2apic_affinity_init()` at `arch/x86/mm/srat.c:28` and `acpi_numa_processor_affinity_init()` at `arch/x86/mm/srat.c:66` validate entry lengths and flags, reject APIC IDs outside `MAX_LOCAL_APIC`, map the proximity domain with `acpi_map_pxm_to_node()`, and record the APIC-ID-to-node relation with `set_apicid_to_node()`. `acpi_parse_memory_affinity()` at `drivers/acpi/numa/srat.c:359` validates each memory affinity entry, calls `numa_add_memblk()`, and marks the node parsed. `acpi_parse_slit()` at `drivers/acpi/numa/srat.c:326` feeds the distance matrix into `numa_set_distance()`. If no memory affinity block survives, `acpi_numa_init()` at `drivers/acpi/numa/srat.c:601` returns `-ENOENT`, and `x86_numa_init()` falls through to another method or to the fake node.

### 17.1.2 Why automatic balancing exists

Local allocation is a good first guess, but it is only a guess. A task may be migrated by the scheduler; a file may be shared by tasks on several nodes; a workload may expand beyond the memory attached to its CPU; a formerly hot page may become cold. Without feedback, the allocator keeps placing new pages according to the current CPU and old pages stay where they were first faulted in. Automatic NUMA balancing addresses that drift with observation. It periodically marks a task's present PTEs as PROT_NONE NUMA hints, lets ordinary accesses trap, records where the fault occurred, and uses the resulting statistics to move tasks toward memory and, selectively, to move folios toward tasks.

The concept is visible in the interface header `include/linux/sched/numa_balancing.h`. Flags such as `TNF_MIGRATED`, `TNF_NO_GROUP`, `TNF_SHARED`, `TNF_FAULT_LOCAL`, and `TNF_MIGRATE_FAIL` classify hinting faults; `task_numa_fault()` is the scheduler's sink for those observations. The mode bits in `include/linux/sched/sysctl.h:22-24` are `NUMA_BALANCING_DISABLED`, `NUMA_BALANCING_NORMAL`, and `NUMA_BALANCING_MEMORY_TIERING`. The feedback loop is not a daemon scanning every page: it is driven from scheduler ticks and task work, and it adapts its scan period according to observed locality.

The reference build does not enable this machinery. `CONFIG_NUMA_BALANCING` is NOT SET: it is a defaultless `bool` at `init/Kconfig:818-829`, absent from `arch/x86/configs/x86_64_defconfig`, and x86's selection of `ARCH_SUPPORTS_NUMA_BALANCING` at `arch/x86/Kconfig:128` (defined at `init/Kconfig:765`) only satisfies a dependency. Consequently the code is source-visible but compiled out in the reference build, and `CONFIG_NUMA_BALANCING_DEFAULT_ENABLED` at `init/Kconfig:841-848` is not effective because its parent is absent. This is exactly the kind of distinction this chapter keeps explicit: a function may be central to the design and still be absent from the kernel binary being described.

### 17.1.3 Why explicit memory policy exists

Automatic balancing is heuristic. Some applications know better. A database may want its buffer pool spread evenly across four nodes; a real-time pipeline may want a working set bound to the node nearest its device; a memory-tier deployment may want hot data on a fast tier and cold data on a slow tier without waiting for reclaim. `mempolicy` exposes that knowledge to user space. It is not a replacement for cpusets: cpusets define the nodes a task may use, while memory policy chooses among the allowed nodes. The cgroup implementation itself belongs to [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md).

The kernel comment at `mm/mempolicy.c:8-64` lists the six user-visible policies: interleave, weighted interleave, bind, preferred, preferred many, and default, with local as a related mode. VMA policy takes priority over task policy on a fault; interrupt allocations ignore policy and use local allocation. The design is intentionally a set of hints plus one hard-ish restriction: `MPOL_BIND` supplies a nodemask that filters the zonelist, while `MPOL_PREFERRED` and `MPOL_PREFERRED_MANY` express preference with ordinary fallback. Weighted interleave adds per-node weights, which is useful when nodes have unequal bandwidth.

`mempolicy` is not a standalone config option. There is no `CONFIG_MEMPOLICY` symbol. `mm/Makefile:87` compiles `mempolicy.o` under `CONFIG_NUMA`, and `CONFIG_NUMA` is `=y` in the reference build. The syscall layer is therefore present, but it depends on the NUMA node model described in chapter 13.

### 17.1.4 Why memory tiers are separate from distance

SLIT distances answer "how far?" but not "how fast is this memory?" A DRAM node and a persistent-memory node may be adjacent in the distance matrix, yet their latency and bandwidth differ by an order of magnitude. Memory tiers add a second ordering. `struct memory_tier` at `mm/memory-tiers.c:13` groups memory types by abstract distance ranges; the constants in `include/linux/memory-tiers.h:13-21` use a 128-unit chunk and set default DRAM at 576. Smaller numbers mean faster tiers. The tier object owns a `lower_tier_mask`, which is the set of all nodes in strictly lower tiers, and the demotion machinery turns that ordering into preferred and fallback targets.

This separation matters in the reference build. `CONFIG_ACPI_HMAT` is NOT SET, so the HMAT parser in `drivers/acpi/numa/hmat.c` is not compiled and no firmware-provided bandwidth numbers override the defaults. Nevertheless `mm/memory-tiers.c` is compiled because `CONFIG_NUMA` is enabled, and `CONFIG_MIGRATION` is enabled because `CONFIG_NUMA_MIGRATION` (`default y` under `NUMA && MMU`, which selects `MIGRATION`) turns it on. The kernel still builds a default DRAM type and can still use tiers for demotion during reclaim, even though automatic hot-page promotion is disabled with `CONFIG_NUMA_BALANCING`. In other words, tier construction and demotion are live; access-time-driven promotion is not.

> **Then and now:** Early 2.6-era Linux material described NUMA largely as a collection of nodes, zones, and zonelists, with placement controlled by a small set of syscalls and by local allocation. The essential idea remains, but Linux 7.4 separates the concerns far more sharply. CPU topology is parsed from layered CPUID leaves into `TOPO_SMT_DOMAIN` through `TOPO_PKG_DOMAIN`; memory topology is parsed from ACPI SRAT/SLIT into node IDs and a distance matrix; `mempolicy` supports seven modes including weighted interleave and preferred-many; automatic NUMA balancing adds a scheduler-driven hint-fault feedback loop; and memory tiers add an abstract-distance hierarchy consumed by reclaim. The old local-versus-remote model has become a placement framework with several independently configurable subsystems.

### 17.1.5 A worked placement story

Consider a two-node x86-64 system. Firmware reports CPUs 0-31 in proximity domain 0 and CPUs 32-63 in proximity domain 1, with memory ranges assigned to each domain. SRAT gives the CPU-to-node map; SLIT says local distance is 10 and remote distance is 21. At boot, `topology_register_apic()` records APIC IDs in domain bitmaps, `x86_numa_init()` creates two `pg_data_t` objects, and `init_cpu_to_node()` assigns each CPU its node. Chapter 13's zonelist construction then makes each node's `ZONE_NORMAL` the first choice for local allocations.

A process starts on CPU 5 and faults anonymous pages. With the default task policy on a post-boot system, `get_task_policy()` resolves through `&preferred_node_policy[0]`, whose mode is `MPOL_PREFERRED` with flags `MPOL_F_MOF | MPOL_F_MORON` (the `&default_policy` object with `MPOL_LOCAL` is used only before `numa_policy_init()` or when `numa_node_id() == NUMA_NO_NODE`), and `alloc_frozen_pages_noprof()` passes `numa_node_id()` as the preferred node. The pages land on node 0. If the scheduler later moves the task to CPU 40, the pages remain on node 0. On a reference kernel, automatic balancing is compiled out, so nothing promotes those pages or migrates the task based on hint faults. If the application knows the working set belongs on node 1, it can call `mbind()` with `MPOL_MF_MOVE` to install a VMA policy and migrate existing folios, or `set_mempolicy()` with `MPOL_PREFERRED` to influence future allocations. If node 1 is a slower tier, memory-tier demotion may later move cold folios there under reclaim, but hot promotion would require a kernel with `CONFIG_NUMA_BALANCING` enabled.

This example is the mental model for the rest of the chapter. Enumeration supplies names; policy selects among them; balancing observes mismatches; tiers classify the destinations; reclaim performs much of the physical movement.

### 17.1.6 Failure modes that shape the design

The topology code is full of defensive branches because firmware is not always a trustworthy description of the machine. Understanding those branches is part of understanding why the kernel chooses canonical node IDs rather than firmware identifiers directly. SRAT processor affinity entries can be absent, disabled, or malformed. `acpi_numa_x2apic_affinity_init()` at `arch/x86/mm/srat.c:28` silently skips entries whose `ACPI_SRAT_CPU_ENABLED` bit is clear and calls `bad_srat()` when the structure is too short or the proximity domain cannot be mapped. `bad_srat()` at `drivers/acpi/numa/srat.c:305` disables SRAT globally, which causes later callback checks to return without recording more state. `x86_acpi_numa_init()` turns that into a failure result, and `x86_numa_init()` falls back to legacy AMD detection or to a single fake node.

Memory affinity entries have their own failure rules. `acpi_parse_memory_affinity()` ignores disabled entries, masks the proximity domain to eight bits for SRAT revision 1, requires `numa_add_memblk()` to succeed, and increments `parsed_numa_memblks` only after a successful insert. If every memory entry is disabled or rejected, `acpi_numa_init()` returns `-ENOENT` even though the processor affinity entries may have created node masks. This is deliberate: a node with CPUs but no discovered memory cannot serve as the basis for zonelists without additional information, so the fallback path creates a node covering all of `max_pfn`.

CPU discovery has a different class of problem: APIC IDs may be duplicated, out of range, or presented in an order that disagrees with the boot processor. `check_for_real_bsp()` at `arch/x86/kernel/cpu/topology.c:126` reads `MSR_IA32_APICBASE` when available and compares the BSP bit with the first firmware-enumerated APIC. If the boot CPU is the first enumerated APIC but does not have the BSP bit, the code assumes a crash kernel and calls `set_nr_cpu_ids(1)` at `:178` rather than risk INIT to the real BSP. If the boot CPU is not the first entry, the BSP bit decides which ID is trusted: a boot CPU with the BSP bit is used despite broken enumeration order, while a boot CPU without it causes the first enumerated APIC to be treated as the real BSP and rejected. `topology_register_apic()` additionally rejects APIC IDs beyond `MAX_LOCAL_APIC` and CPUs beyond `nr_cpu_ids`. These are safety decisions, not performance tuning: a wrong CPU number map would corrupt per-CPU data and scheduler state.

The AMD parser illustrates a third category: information that exists but is not documented in a stable, APIC-addressable form. The comment in `store_node()` at `arch/x86/kernel/cpu/topology_amd.c:50-58` explains that family 17h and later might allow inferring node identity from the DIE domain, but that this is guesswork. The kernel therefore keeps `amd_nodes_per_pkg` and `amd_node_id` in `struct topo_scan` instead of inventing a domain. `cpu_topology_fixup_amd()` at `:220` adjusts `core_id` only for older families where multiple nodes per package are known to affect the core numbering. This conservative approach is why a node ID should never be derived from the number of package bits in an APIC ID.

Finally, memoryless nodes complicate every consumer. `Documentation/mm/numa.rst:55-59` states that x86 hides a node representing a cell with no memory and reassigns its CPUs to a node with memory. The code implements that through `numa_init_array()` at `arch/x86/mm/numa.c:161`, which round-robins unknown CPUs across online nodes, and through `init_cpu_to_node()` at `arch/x86/mm/numa.c:295`, which clears assignments to offline nodes. The practical consequence is that `cpu_to_node(cpu)` is the correct local node name, but the node's memory may physically belong elsewhere. That is why allocation uses `numa_mem_id()` as the local memory node, and why automatic balancing checks `node_state(dst_nid, N_MEMORY)` before considering migration.

### 17.1.7 How a reader should trace a placement decision

When confronted with a concrete placement question, follow the same order the kernel uses. First ask whether the address is in a VMA with a policy. `get_vma_policy()` resolves a VMA policy before a task policy, and shared objects may supply their own policy through `vm_ops->get_policy()`. Second ask whether the nodemask is constrained by cpusets. `mpol_set_nodemask()` intersects with `cpuset_current_mems_allowed`, and `cpuset_nodemask_valid_mems_allowed()` is checked again for bind allocations. Third ask which zone the allocation wants: `apply_policy_zone()` prevents low-zone allocations from being governed by a policy intended for the highest policy zone. Fourth ask how the policy maps to a preferred node: `policy_nodemask()` handles that translation. Fifth ask whether the allocator can satisfy the request on the preferred node; if not, the zonelist and the GFP flags determine fallback.

For an existing folio, the order is similar but ends in migration. A fault that discovers a PROT_NONE hint calls `numa_migrate_check()`, which calls `mpol_misplaced()`. If the policy is not migrate-on-fault, no movement occurs. If it is, `should_numa_migrate_memory()` may still reject the move as shared, temporary, too cold for promotion, or rate-limited. Only after those checks does `migrate_misplaced_folio_prepare()` isolate the folio and `migrate_misplaced_folio()` allocate a destination. This chain explains why "NUMA balancing" cannot be equated with the presence of a migration function: migration is the final, heavily filtered step.

For pressure-driven movement, start instead in chapter 16. Reclaim decides that a node is under pressure and asks the tier layer for a target. `next_demotion_node()` returns one preferred node chosen from `node_demotion[]`; `node_get_allowed_targets()` returns the broader lower-tier mask. Demotion is a reclaim action and is disabled by default through `numa_demotion_enabled`. It does not depend on hinting PTEs, and in the reference build it is the only movement path that is actually compiled for tiered memory.

### 17.1.8 Why the four mechanisms are kept separate

It is tempting to merge topology enumeration, policy, balancing, and tiering into one "NUMA subsystem", but the code shows four different lifetimes and four different authorities. Enumeration runs once at boot, or on hotplug events, and produces immutable-ish names: node IDs, CPU masks, and distances. Policy is per task, per VMA, or per shared object, and is set by explicit system calls. Automatic balancing is a dynamic control loop owned by the scheduler and gated by a build option. Tiering is a classification graph maintained under a mutex and published with RCU, consumed by reclaim and migration. Each has a different update rate and a different failure mode, so a single monolithic object would either serialize hot paths unnecessarily or mix policy with observation.

The separation also allows different deployments. A small two-socket machine can run with NUMA enabled, policy available, balancing compiled out, and one memory tier. A large machine with heterogeneous memory can enable demotion without enabling hint-fault promotion. A database can pin its buffer pool with `mbind()` even when automatic balancing is disabled. A workload with no special needs can rely on local allocation. None of these choices requires rewriting the others. The price is conceptual overhead: the reader must track which subsystem is answering which question.

The rest of this chapter is organized around that separation. Section 17.2 names the objects and fields. Section 17.3 follows the functions that create, consult, and update them. Section 17.4 states the ownership boundaries. Section 17.5 records the build-specific facts that a reviewer or porting engineer must not miss. Section 17.6 consolidates the configuration symbols, and section 17.7 points to the official documents that describe the user interfaces.

## 17.2 Key data structures

### 17.2.1 Nodes, zones, and the canonical node ID

[Chapter 13, Physical memory management](13-physical-memory.md) introduced `struct pglist_data`, typedef'd to `pg_data_t` and defined at `include/linux/mmzone.h:1487`. NUMA code consumes the same fields: `node_zones[MAX_NR_ZONES]` at `:1493`, `node_zonelists[MAX_ZONELISTS]` at `:1500`, `nr_zones` at `:1502`, `node_start_pfn` at `:1524`, `node_present_pages` at `:1525`, `node_spanned_pages` at `:1526`, and `node_id` at `:1528`. The `memtier` pointer at `include/linux/mmzone.h:1618` is the field this chapter adds to the picture. `NODE_DATA(nid)` maps a node ID to its descriptor; `node_distance()` returns the SLIT-derived distance; `node_online()` and `node_state()` answer topology questions used by both allocation and balancing.

Node IDs are canonical because every other subsystem uses them. `cpumask_of_node()` in `arch/x86/mm/numa.c:416` returns `node_to_cpumask_map[node]`. `numa_node_id()` returns the node of the current CPU; `numa_mem_id()` returns the nearest node with memory, which matters on memoryless CPU nodes. `struct zoneref` at `include/linux/mmzone.h:1425` and `struct zonelist` at `include/linux/mmzone.h:1444` encode the fallback order; `zonelist_zone()` at `include/linux/mmzone.h:1855` and `zone_to_nid()` at `include/linux/mmzone.h:1756` extract the node from a selected zone reference, as in `zone_to_nid(zonelist_zone(z))`. Policy code repeatedly calls `first_zones_zonelist()` with a nodemask so that the selected node is not merely preferred but permitted.

A practical warning: a Linux node is not a CPUID package. The x86 topology parser has seven levels; a NUMA node may correspond to a die, a group of dies, a whole package, or a memory-only initiator. Do not translate `topology_physical_package_id()` into a node ID. Use `cpu_to_node()`, `numa_cpu_node()`, or `NODE_DATA()` as the source of truth.

### 17.2.2 CPU topology structures

`struct cpuinfo_topology` at `arch/x86/include/asm/processor.h:80` is the per-CPU result of CPUID parsing. Its fields include `initial_apicid` at `:84`, `pkg_id` at `:87`, `die_id` at `:90`, `core_id` at `:96`, `logical_pkg_id` at `:99`, `logical_die_id` at `:100`, `logical_core_id` at `:101`, `amd_node_id` at `:104`, and `llc_id` at `:107`. The `logical_*` IDs are compact indices derived by `topology_get_logical_id()`, while the physical IDs are raw APIC-ID fields. The distinction matters because sysfs and scheduler code generally want compact indices, whereas firmware tables use raw APIC IDs.

`struct topo_scan` at `arch/x86/kernel/cpu/topology.h:5` is a stack-local parsing context. Its `dom_shifts[]` and `dom_ncpus[]` arrays describe each domain before the global `x86_topo_system` is fixed. `topology_update_dom()` at `arch/x86/kernel/cpu/topology.h:49` changes one domain; `topology_set_dom()` at `arch/x86/kernel/cpu/topology_common.c:19` changes one domain and propagates the shift upward. That propagation is why a parser can describe only the levels it knows and still leave a coherent hierarchy.

The x86 map from APIC IDs to nodes is simple and explicit: `__apicid_to_node[MAX_LOCAL_APIC]` at `arch/x86/mm/numa.c:47` is initialized to `NUMA_NO_NODE`, and `numa_cpu_node()` at `:53` reads it through the early per-CPU APIC ID. `x86_cpu_to_apicid` and `x86_cpu_to_acpiid` are early per-CPU arrays defined at `arch/x86/kernel/cpu/topology.c:41-42`; `cpuid_to_apicid[]` at `:50` is the persistent CPU-number-to-APIC-ID table. `apic_maps[TOPO_MAX_DOMAIN]` at `:53` holds bitmaps of registered APIC IDs per topology domain.

### 17.2.3 `struct mempolicy`

`struct mempolicy` is defined at `include/linux/mempolicy.h:47` in the `CONFIG_NUMA` branch. Its fields are compact but carry all the placement state:

- `refcnt` is an atomic reference count. Default and per-node preferred policies are static objects with a count of one; dynamically created policies live in the `numa_policy` slab cache and are freed by `__mpol_put()` at `mm/mempolicy.c:511` when the count reaches zero.
- `mode` is one of the `MPOL_*` values from `include/uapi/linux/mempolicy.h:19-28`.
- `flags` holds both user mode flags and internal flags. `MPOL_F_STATIC_NODES`, `MPOL_F_RELATIVE_NODES`, and `MPOL_F_NUMA_BALANCING` come from user space; `MPOL_F_SHARED`, `MPOL_F_MOF`, and `MPOL_F_MORON` are internal, defined at `include/uapi/linux/mempolicy.h:64-66`.
- `nodes` is the policy nodemask. For bind and interleave it is the full set; for preferred it is reduced to a single node; for preferred-many it is the preference set.
- `home_node` is the node used for `MPOL_BIND` and `MPOL_PREFERRED_MANY` when a home node has been supplied by `set_mempolicy_home_node`.
- `w` is a union. `w.user_nodemask` preserves the original user nodemask when static or relative flags are used; `w.cpuset_mems_allowed` records the cpuset mask against which the policy nodes were interpreted.

The non-NUMA branch at `include/linux/mempolicy.h:185-305` is a stub: `struct mempolicy` is empty at `:188`, and helpers such as `get_task_policy()` and `mpol_misplaced()` become no-ops. Because `CONFIG_NUMA=y` in the reference build, the real branch at `:23-184` is compiled; the stub is not. There is no `CONFIG_MEMPOLICY`.

### 17.2.4 Shared policies and VMA attachment

A task policy lives in `task_struct.mempolicy`; a VMA policy lives in `vm_area_struct.vm_policy`. Shared memory objects need a third representation because multiple mappings of the same object must see the same policy. `struct shared_policy` at `include/linux/mempolicy.h:113` is an `rb_root` plus an `rwlock_t`; `struct sp_node` at `:117` has `nd`, `start`, `end`, and `policy`. The tree is maintained by `sp_lookup()`, `sp_insert()`, `mpol_shared_policy_lookup()`, and `mpol_set_shared_policy()` in `mm/mempolicy.c`. A policy marked `MPOL_F_SHARED` needs a conditional reference count, which is why `mpol_cond_put()` exists at `include/linux/mempolicy.h:82`.

`get_vma_policy()` at `mm/mempolicy.c:2067` resolves the effective policy. It first calls `__get_vma_policy()` at `mm/mempolicy.c:2044`, which invokes `vma->vm_ops->get_policy()` when present and otherwise returns `vma->vm_policy`. If no VMA policy exists, it falls back to `get_task_policy(current)`. For interleave modes it adds the VMA's page offset and the address offset to the interleave index. That index is what makes VMA interleaving stable across processes mapping the same object: the policy depends on file offset, not on allocation order.

`vma_migratable()` at `mm/mempolicy.c:2016` gates migration. It rejects `VM_IO`, `VM_PFNMAP`, DAX mappings, hugetlb mappings whose hstate does not support migration, and file mappings whose GFP zone is below `policy_zone`. `policy_zone` is declared at `include/linux/mempolicy.h:151` and checked by `check_highest_zone()` at `:153`; the rule is that only the highest zone participating in policy is governed. This is why `mbind()` on a `ZONE_DMA` mapping may install a policy but not move existing pages.

### 17.2.5 Scheduler-side NUMA structures

`struct task_struct` carries the scheduler's NUMA state. The fields at `include/linux/sched.h:1392-1436` include `numa_scan_seq`, `numa_scan_period`, `numa_scan_period_max`, `numa_preferred_nid`, `numa_work`, `numa_group`, `numa_faults`, `total_numa_faults`, `numa_faults_locality[3]`, and `numa_pages_migrated`. `numa_faults` is split into memory-side and CPU-side buffers, each with private and shared regions, so the scheduler can compare where a task's pages are with where it executes.

`struct mm_struct` holds address-space-wide scan state: `numa_next_scan` at `include/linux/mm_types.h:1394`, `numa_scan_offset` at `:1397`, and `numa_scan_seq` at `:1400`. These fields prevent multiple threads from repeatedly rescanning the same PTEs. Per-VMA state lives in `struct vma_numab_state` at `include/linux/mm_types.h:772`, with `next_scan` at `:778`, `pids_active_reset` at `:784`, `start_scan_seq` at `:799`, and `prev_scan_seq` at `:805`. A VMA is skipped until its scan delay expires and is not rescanned twice in the same sequence.

`struct numa_group` at `kernel/sched/fair.c:2415` aggregates related tasks. It contains `refcount`, `lock`, `nr_tasks`, `gid`, `active_nodes`, `rcu`, `total_faults`, `max_faults_cpu`, and a flexible `faults[]` array split into memory and CPU regions. The comment at `kernel/sched/fair.c:2426-2432` explains that CPU faults are weighted more heavily because they decide whether memory should move toward the CPU. Grouping is what prevents two threads sharing a page from repeatedly migrating it in opposite directions.

### 17.2.6 Memory-tier structures

`struct memory_dev_type` at `include/linux/memory-tiers.h:24` represents a class of memory. Its `tier_sibling` list links types in the same tier, `list` links types managed by one driver, `adistance` is the abstract distance, `nodes` is the nodemask of nodes with that type, and `kref` controls lifetime. `MEMTIER_CHUNK_BITS` and `MEMTIER_CHUNK_SIZE` at `:13-14` define the 128-unit bucket; `MEMTIER_ADISTANCE_DRAM` at `:21` is 576, deliberately offset so slightly faster devices can share the DRAM tier.

`struct memory_tier` at `mm/memory-tiers.c:13` has `list`, `memory_types`, `adistance_start`, `dev`, and `lower_tier_mask`. Tiers are ordered by `adistance_start`; `get_memtier_nodemask()` at `:148` ORs together the `nodes` masks of all member types. `struct demotion_nodes` at `:29` has a single `preferred` nodemask, and `struct node_memory_type_map` at `:33` has `memtype` and `map_count`. The global `node_demotion[]` pointer at `mm/memory-tiers.c:131` exists inside the `#ifdef CONFIG_NUMA_MIGRATION` block that runs from `:72` to `:132`, and that symbol is enabled in the reference build.

The sysfs view is derived from these objects. `memory_tier_subsys` at `mm/memory-tiers.c:49` is named `memory_tiering`; `nodelist_show()` at `mm/memory-tiers.c:169` emits the `nodelist` attribute described in `Documentation/ABI/testing/sysfs-kernel-mm-memory-tiers`. `numa_demotion_enabled` at `mm/memory-tiers.c:937` defaults to false and is exposed by `demotion_enabled_store()` at `mm/memory-tiers.c:947` when `CONFIG_SYSFS` is enabled. The ABI document `Documentation/ABI/testing/sysfs-kernel-mm-numa` explicitly warns that demotion may move shared pages outside a cpuset; the cgroup rules themselves are chapter 26's responsibility.

### 17.2.7 Weighted interleave state

`struct weighted_interleave_state` at `mm/mempolicy.c:159` has `mode_auto` and a flexible `iw_table[]`. The global `wi_state`, `node_bw_table`, and `wi_state_lock` at `:164-171` maintain a RCU-published table of per-node weights. `get_il_weight()` at `mm/mempolicy.c:191` defaults every node to weight one. `reduce_interleave_weights()` at `mm/mempolicy.c:208` scales bandwidth values into the range `[1, weightiness]`, where `weightiness` is 32 at `mm/mempolicy.c:153`, and divides by the GCD so that ratios such as 1:2 are stored rather than 16:32. `mempolicy_set_node_perf()` at `mm/mempolicy.c:248` updates the table from `struct access_coordinate` bandwidth values. This mechanism is part of `mempolicy`, not automatic balancing: it changes how interleave chooses a node, not whether PTEs are scanned.

### 17.2.8 Topology diagram

The first diagram shows the two discovery paths and their join point. It is a logical diagram, not a claim that every system has all levels populated; 7.4 represents unenumerated levels with zero width.

```mermaid
flowchart TB
    subgraph CPUID["CPU topology — arch/x86/kernel/cpu"]
        A["CPUID leaf 1: initial APIC ID"] --> B["cpu_parse_topology_ext: leaves 0x1f, 0x80000026, 0xb"]
        B --> C["topology_set_dom: SMT CORE MODULE TILE DIE DIEGRP PKG"]
        C --> D["struct x86_topology_system dom_shifts and dom_size"]
        E["AMD leaf 0x8000001e / 0x80000008 / FAM10h MSR"] --> F["topology_amd.c: amd_node_id and amd_nodes_per_pkg"]
        F --> G["struct cpuinfo_topology amd_node_id"]
    end
    subgraph FW["Memory topology — ACPI"]
        H["MADT processor entries"] --> I["topology_register_apic: x86_cpu_to_apicid and cpuid_to_apicid"]
        J["SRAT processor affinity"] --> K["set_apicid_to_node: __apicid_to_node"]
        L["SRAT memory affinity"] --> M["numa_add_memblk: memory ranges per PXM"]
        N["SLIT distance matrix"] --> O["numa_set_distance"]
    end
    I --> P["init_cpu_to_node"]
    K --> P
    P --> Q["cpu_to_node and node_to_cpumask_map"]
    M --> R["numa_register_nodes: struct pglist_data per node"]
    O --> R
    Q --> S["Linux node IDs — canonical names used by allocator and scheduler"]
    R --> S
    G --> S
```

### 17.2.9 What the structures do not contain

A useful negative observation is that `struct mempolicy` contains no pointer to a task, a VMA, or a cgroup. It is a passive value object referenced from several places. A `struct memory_tier` contains no page lists; it classifies nodes and computes target masks. A `struct numa_group` contains no folios; it accumulates fault statistics. Movement is performed by migration and reclaim, which consult these objects. Keeping those roles separate is why the code can support user policy, automatic balancing, and demotion without making one subsystem own all placement decisions.

### 17.2.10 Queue and migration control structures

`mbind()` must do two jobs that look similar but are distinct: install a policy on VMAs and, optionally, move pages that already violate it. `struct queue_pages` at `mm/mempolicy.c:651` supports the first job's page walk. Its fields are `pagelist`, `flags`, `nmask`, `start`, `end`, `first`, `large`, and `nr_failed`. The `large` field remembers the last large folio encountered so that a PMD-range walk can avoid duplicating work. `nr_failed` counts folios that could not be isolated at that time. `queue_folio_required()` at `mm/mempolicy.c:668` implements the test: a folio belongs in the list when its node is in `nmask`, unless `MPOL_MF_INVERT` is set, in which case it belongs when the node is outside the mask. `do_mbind()` always adds `MPOL_MF_INVERT` when collecting pages, because it wants the misplaced ones.

`struct migration_mpol` at `mm/mempolicy.c:646` is the second job's context. It contains only `pol` and `ilx`, but those two values are enough for `alloc_migration_target_by_mpol()` to allocate a destination folio under the same policy. For interleave policies, `ilx` is derived from the virtual address of the folio being moved, so migration preserves the policy's offset-based distribution rather than simply round-robining through the list. The code in `do_mbind()` at `mm/mempolicy.c:1608-1635` computes that base by locating one of the queued folios in a VMA and subtracting `folio->index >> order`.

The migration reason codes are also part of the data model. `MR_MEMPOLICY_MBIND` identifies explicit relocation from `mbind()`, while `MR_NUMA_MISPLACED` identifies automatic balancing. They are not decorative labels: migration uses them for behavior such as deciding whether to avoid splitting a large folio, visible in the `nosplit` computation at `mm/migrate.c:1860`. A reader comparing two migration traces should therefore look at the reason code before assuming the two paths have identical constraints.

### 17.2.11 Performance coordinates and access classes

`struct access_coordinate` at `include/linux/node.h:29` has four unsigned fields: `read_bandwidth`, `write_bandwidth`, `read_latency`, and `write_latency`. The enum `access_coordinate_class` at `:42` distinguishes `ACCESS_COORDINATE_LOCAL`, which relates a target to its nearest initiator, from `ACCESS_COORDINATE_CPU`, which relates a target to the nearest CPU node. These are the inputs that let a tiering algorithm say more than "this node is far". HMAT uses this structure when compiled; even without HMAT, the interface is used by `mempolicy_set_node_perf()` to derive weighted interleave weights.

`mempolicy_set_node_perf()` at `mm/mempolicy.c:248` uses the minimum of read and write bandwidth as the node's bandwidth value. This is conservative: an interleave policy should not overweight a node whose write path is narrow even if its reads are fast. The function maintains two RCU-protected structures: `node_bw_table` holds raw bandwidths and `wi_state` holds reduced weights. If the state is in manual mode, bandwidth data is still updated but weights are not overwritten. This design separates observation from policy override and is a good example of how a performance signal can be available without forcing a placement change.

`mt_set_default_dram_perf()` at `mm/memory-tiers.c:736` uses the same structure to establish a reference DRAM baseline. It rejects coordinates with zero latency or bandwidth and checks that candidate DRAM nodes differ by no more than ten percent in each dimension. If they differ more, `default_dram_perf_error` is set and the default-DRAM-based algorithm is disabled. `mt_perf_to_adistance()` at `:785` computes abstract distance as DRAM distance scaled by latency ratio and inverse bandwidth ratio. These functions are available in the tree, but the HMAT provider that calls them is not compiled in the reference build.

### 17.2.12 Default policy objects

Three policy objects are worth distinguishing. `default_policy` at `mm/mempolicy.c:140` is a static object with `mode = MPOL_LOCAL` and a reference count of one; it is never freed and is what `get_task_policy()` returns when a task has no policy and no per-node preferred policy. `preferred_node_policy[]` at `mm/mempolicy.c:145` is an array of static `struct mempolicy` objects, one per node. `numa_policy_init()` at `mm/mempolicy.c:3376` initializes each with `MPOL_PREFERRED`, `MPOL_F_MOF | MPOL_F_MORON`, and a nodemask containing only that node. That array is why the default behavior can be described as "prefer the local node with migrate-on-fault intent" without allocating a policy for every task.

The boot task is a special case. `numa_policy_init()` computes an interleave nodemask over nodes with at least 16 MiB of memory, or the largest node if all are smaller, and calls `do_set_mempolicy(MPOL_INTERLEAVE, 0, &interleave_nodes)` at `mm/mempolicy.c:3423`. Other tasks inherit or reset policy through normal task creation paths. `numa_default_policy()` at `mm/mempolicy.c:3430` explicitly calls `do_set_mempolicy(MPOL_DEFAULT, 0, NULL)`, which installs no policy object and causes subsequent allocations to resolve through `get_task_policy()` again. Confusing the static local object with the systeminit interleave policy is a common source of wrong statements about "the default NUMA policy".

## 17.3 Control flow through named functions

### 17.3.1 Boot-time topology and node construction

The boot path begins with early CPU identification. `early_identify_cpu()` in `arch/x86/kernel/cpu/common.c:1821` calls `cpu_init_topology()`, defined at `arch/x86/kernel/cpu/topology_common.c:237`. That function runs `parse_topology()` in early mode, copies the computed shifts into `x86_topo_system.dom_shifts`, computes each `dom_size` at `:240-246`, and records `__amd_nodes_per_pkg` at `arch/x86/kernel/cpu/topology_common.c:261`.

`parse_topology()` at `arch/x86/kernel/cpu/topology_common.c:122` initializes `c->topo` with defaults, reads the initial APIC ID from CPUID leaf 1, and selects a parser by vendor. AMD and Hygon CPUs call `cpu_parse_topology_amd()`; Intel CPUs call `cpu_parse_topology_ext()` with a legacy fallback; Centaur and Zhaoxin use `parse_legacy()`. `cpu_parse_topology_ext()` at `arch/x86/kernel/cpu/topology_ext.c:134` tries CPUID leaf `0x1f`, then `0x80000026`, then `0xb`. `topo_subleaf()` at `:46` maps the level type to a domain through `topo_domain_map_0b_1f[]` or `topo_domain_map_80000026[]`, checks the reported X2APIC ID, and calls `topology_set_dom()`.

The AMD parser is a useful example of layered fallback. `cpu_parse_topology_amd()` at `arch/x86/kernel/cpu/topology_amd.c:209` first calls `topoext_fixup()`, then `parse_topology_amd()`. That helper at `arch/x86/kernel/cpu/topology_amd.c:178` uses extended topology leaves first; if none are present, it calls `parse_8000_0008()` at `:11`; then it calls `parse_8000_001e()` at `:62` for the AMD node ID and, on older families, `parse_fam10h_node_id()` at `:128` for the `MSR_FAM10H_NODE_ID` fallback. `store_node()` at `:48` records `amd_nodes_per_pkg` and `amd_node_id` in `struct topo_scan`. `topo_set_ids()` at `arch/x86/kernel/cpu/topology_common.c:184` later copies `amd_node_id` into `cpuinfo_topology` and calls `cpu_topology_fixup_amd()` for families below 0x17.

APIC registration is a separate path. `topology_register_boot_apic()` at `arch/x86/kernel/cpu/topology.c:282` records the boot CPU's APIC ID. ACPI MADT parsing calls `topology_register_apic()` from `arch/x86/kernel/acpi/boot.c:228` for x2APIC entries and `:285` for LAPIC entries. The public wrapper at `arch/x86/kernel/cpu/topology.c:261` rejects APIC IDs beyond `MAX_LOCAL_APIC`, BSP-order violations detected by `check_for_real_bsp()`, and CPUs beyond `nr_cpu_ids`. The static helper at `arch/x86/kernel/cpu/topology.c:230` sets `phys_cpu_present_map`, assigns a CPU number with `topo_get_cpunr()`, stores `cpuid_to_apicid[cpu]`, and sets the bits for each topology domain. `topology_init_possible_cpus()` at `arch/x86/kernel/cpu/topology.c:452` then sizes `cpu_possible_mask` and `cpu_present_mask` and computes `__max_logical_packages`, `__max_dies_per_package`, `__max_threads_per_core`, `__num_cores_per_package`, and `__num_threads_per_package`.

`arch/x86/kernel/setup.c:1247` shows the ordering: apply command-line limits, parse SMP configuration, map the local APIC, call `topology_init_possible_cpus()`, then `init_cpu_to_node()` and `init_gi_nodes()`. Memory topology has already been initialized earlier by `initmem_init()` at `arch/x86/mm/init_64.c:832`, which calls `x86_numa_init()`. Because `CONFIG_NUMA=y`, the real `x86_numa_init()` in `arch/x86/mm/numa.c:232` is compiled; the `#ifndef CONFIG_NUMA` stub at `arch/x86/mm/init_64.c:825` is not. Inside the real function, the `#ifdef CONFIG_ACPI_NUMA` branch at `arch/x86/mm/numa.c:235` is compiled because `CONFIG_X86_64_ACPI_NUMA` selects `ACPI_NUMA`; the `#ifdef CONFIG_AMD_NUMA` branch at `:239` is also compiled. ACPI is tried first, and legacy AMD detection is the fallback.

### 17.3.2 ACPI SRAT, SLIT, and node registration

`x86_acpi_numa_init()` at `arch/x86/mm/srat.c:105` is a thin wrapper that calls `acpi_numa_init()` and rejects a disabled SRAT. `acpi_numa_init()` at `drivers/acpi/numa/srat.c:601` parses the SRAT header, walks processor affinity entries with `acpi_table_parse_entries_array()`, walks memory affinity entries with `acpi_table_parse_srat()`, parses SLIT, and then processes CXL Fixed Memory Window Structures so that memory not described by SRAT can still receive a node. The `hotpluggable` flag computed in `acpi_parse_memory_affinity()` is guarded by `CONFIG_MEMORY_HOTPLUG`, which is NOT SET in the reference build, so that marking path is not active here.

Processor affinity callbacks write into `__apicid_to_node[]`; memory affinity callbacks write `numa_memblks`. `numa_register_nodes()` at `arch/x86/mm/numa.c:126` validates memblock coverage with `memblock_validate_numa_coverage()`, obtains the PFN range for each possible node with `get_pfn_range_for_nid()`, allocates `pg_data_t` with `alloc_node_data()`, and calls `node_set_online()`. `numa_init_array()` at `arch/x86/mm/numa.c:161` round-robins CPUs whose firmware node is unknown across online nodes, which is the documented workaround for mainboards that attach memory to only one CPU.

After node registration, `init_cpu_to_node()` at `arch/x86/mm/numa.c:295` copies `numa_cpu_node(cpu)` into the early per-CPU map, brings online any node that has CPUs but was not yet online, and calls `numa_set_node()`. `numa_set_node()` at `arch/x86/mm/numa.c:76` handles both the early case, where no per-CPU area exists yet, and the later case, where it also calls `set_cpu_numa_node()`. The resulting `cpu_to_node()` mapping is the canonical relation consumed by allocator, scheduler, and policy code.

### 17.3.3 Installing and querying policy

The `mbind()` syscall is `SYSCALL_DEFINE6(mbind, ...)` at `mm/mempolicy.c:1853`. It calls `kernel_mbind()` at `mm/mempolicy.c:1765`, which untags the address, calls `sanitize_mpol_flags()` at `mm/mempolicy.c:1747`, copies the user nodemask with `get_nodes()` at `mm/mempolicy.c:1684`, and calls `do_mbind()` at `mm/mempolicy.c:1512`. `sanitize_mpol_flags()` is important: it splits mode flags from the mode, rejects `MPOL_F_STATIC_NODES` combined with `MPOL_F_RELATIVE_NODES`, and permits `MPOL_F_NUMA_BALANCING` only for `MPOL_BIND` and `MPOL_PREFERRED_MANY`, setting `MPOL_F_MOF` and `MPOL_F_MORON` internally.

`do_mbind()` validates flags and alignment, requires `CAP_SYS_NICE` for `MPOL_MF_MOVE_ALL`, creates a policy with `mpol_new()` at `mm/mempolicy.c:466`, and intersects the user nodemask with allowed memory nodes in `mpol_set_nodemask()` at `mm/mempolicy.c:429`. It then holds `mmap_write_lock`, calls `queue_pages_range()` at `mm/mempolicy.c:1006` to walk the range and collect folios that do not match the requested nodes, and uses `mbind_range()` at `mm/mempolicy.c:1065` to split or merge VMAs and install the policy with `vma_replace_policy()` at `mm/mempolicy.c:1035`. If `MPOL_MF_MOVE` or `MPOL_MF_MOVE_ALL` was requested and the page list is nonempty, it calls `migrate_pages()` at `mm/mempolicy.c:1640` with `alloc_migration_target_by_mpol()` and reason `MR_MEMPOLICY_MBIND`. `MPOL_MF_STRICT` converts any migration failure into `-EIO`.

The `set_mempolicy()` syscall is `SYSCALL_DEFINE3(set_mempolicy, ...)` at `mm/mempolicy.c:1880`. It calls `kernel_set_mempolicy()` at `mm/mempolicy.c:1861`, performs the same sanitization and nodemask copy, and calls `do_set_mempolicy()` at `mm/mempolicy.c:1093`. `do_set_mempolicy()` creates the policy, takes `task_lock(current)`, calls `mpol_set_nodemask()`, replaces `current->mempolicy`, and resets `il_prev` and `il_weight` for interleave modes. `numa_policy_init()` at `mm/mempolicy.c:3376` uses the same helper to give systeminit an interleave policy over nodes with at least 16 MiB of memory, so the boot task does not simply pile allocations onto node 0.

`get_mempolicy()` is `SYSCALL_DEFINE5(get_mempolicy, ...)` at `mm/mempolicy.c:2009` and calls `kernel_get_mempolicy()` at `mm/mempolicy.c:1980`, which calls `do_get_mempolicy()` at `mm/mempolicy.c:1173`. `do_get_mempolicy()` can report the task policy, the VMA policy at an address, the next interleave node with `MPOL_F_NODE`, or `cpuset_current_mems_allowed` with `MPOL_F_MEMS_ALLOWED`. It deliberately does not fall back to task policy when `MPOL_F_ADDR` names a VMA with no policy; that case reports `MPOL_DEFAULT`.

`set_mempolicy_home_node` is `SYSCALL_DEFINE4(set_mempolicy_home_node, ...)` at `mm/mempolicy.c:1786`. It validates the range, requires `flags == 0`, checks that `home_node` is online, and walks VMAs under `mmap_write_lock`. It only accepts VMAs whose policy is `MPOL_BIND` or `MPOL_PREFERRED_MANY`, duplicates the policy with `mpol_dup()`, sets `new->home_node`, and calls `mbind_range()`. This is the bridge between explicit policy and tier-aware placement: a bind set may span nodes, while the home node identifies where the allocation should start.

The `migrate_pages()` syscall at `mm/mempolicy.c:1972` is related but distinct. It does not install a policy; it moves existing folios of a task from one nodemask to another through `kernel_migrate_pages()` at `mm/mempolicy.c:1886` and `do_migrate_pages()` at `mm/mempolicy.c:1362`. That path is useful when an administrator wants to relocate a workload without changing its future allocation policy.

### 17.3.4 From policy to allocation

Every allocation that wants policy eventually reaches `alloc_pages_mpol()` at `mm/mempolicy.c:2475`. `policy_nodemask()` at `mm/mempolicy.c:2297` translates the policy into a preferred node and an optional nodemask:

- `MPOL_PREFERRED` overrides the preferred node with `first_node(pol->nodes)`.
- `MPOL_PREFERRED_MANY` returns the policy nodemask and optionally overrides the node with `home_node`.
- `MPOL_BIND` returns the nodemask only when `apply_policy_zone()` permits the requested zone and the nodemask is valid under the cpuset; it also honors `home_node`.
- `MPOL_INTERLEAVE` and `MPOL_WEIGHTED_INTERLEAVE` override the node using `interleave_nid()` or `weighted_interleave_nid()`.

`alloc_pages_preferred_many()` at `:2442` implements a two-pass strategy: first try only the preferred nodes with direct reclaim and `__GFP_NOFAIL` removed, then retry across the full system with the original flags. `alloc_pages_mpol()` then calls `__alloc_frozen_pages_noprof()` with the computed `nid` and nodemask. For successful interleave allocations it increments `NUMA_INTERLEAVE_HIT` when the actual page node equals the selected node.

`vma_alloc_folio_noprof()` at `mm/mempolicy.c:2563` is the VMA-aware entry point. It calls `get_vma_policy()`, passes the interleave index to `folio_alloc_mpol_noprof()`, and conditionally releases the policy reference. `alloc_frozen_pages_noprof()` at `mm/mempolicy.c:2580` is the non-VMA entry: it uses `get_task_policy(current)` unless in interrupt context or `__GFP_THISNODE` is set, and passes `NO_INTERLEAVE_INDEX` so that process interleave uses the task's running counter rather than a VMA offset. This is the precise point where a policy becomes a preferred node in the page allocator; the subsequent zonelist walk is chapter 13's machinery.

### 17.3.5 Automatic balancing feedback loop

The second diagram shows the feedback loop. Every function named in the diagram exists in the tree, but in the reference build the `CONFIG_NUMA_BALANCING` branch is not compiled, so the loop is explanatory rather than active.

```mermaid
flowchart LR
    A["scheduler tick: task_tick_numa"] --> B["task_work_add: p->numa_work"]
    B --> C["task_numa_work: choose scan window"]
    C --> D["change_prot_numa: PROT_NONE hinting PTEs"]
    D --> E["ordinary access: NUMA hinting fault"]
    E --> F["do_numa_page: revalidate PTE and find folio"]
    F --> G["numa_migrate_check: classify access and call mpol_misplaced"]
    G --> H{"target node?"}
    H -->|"no"| I["numa_rebuild_single_mapping / numa_rebuild_large_mapping"]
    H -->|"yes"| J["migrate_misplaced_folio_prepare"]
    J --> K["migrate_misplaced_folio in mm/migrate.c"]
    K --> L["task_numa_fault: account per-node and per-CPU faults"]
    I --> L
    L --> M["task_numa_placement and numa_migrate_preferred"]
    M --> N["task_numa_migrate"]
    N -->|"future scans use updated locality"| C
    M -. "reference build: CONFIG_NUMA_BALANCING NOT SET" .-> C
```

The loop starts in `task_tick_numa()` at `kernel/sched/fair.c:4587`, which uses `curr->se.sum_exec_runtime` rather than wall time so that busy tasks drive the scan. When `p->mm->numa_next_scan` has passed, it adds `p->numa_work` with `TWA_RESUME`. `init_numa_balancing()` at `kernel/sched/fair.c:4537` initializes the work item, scan period, preferred node, and fault arrays.

`task_numa_work()` at `kernel/sched/fair.c:4280` is the expensive part. It skips exiting tasks, tasks constrained to one cpuset node, and VMAs that are non-migratable, read-only shared, inaccessible, or not recently accessed. It allocates `vma->numab_state` if needed, respects `numa_balancing_scan_delay`, and calls `change_prot_numa(vma, start, end)` at `kernel/sched/fair.c:4470`. `change_prot_numa()` at `mm/mempolicy.c:916` calls `change_protection()` with `MM_CP_PROT_NUMA` and counts `NUMA_PTE_UPDATES`. The result is not a migration yet; it is a trap that converts future accesses into samples.

A hinting fault reaches `do_numa_page()` at `mm/memory.c:6422`. It revalidates the PTE under `vmf->ptl`, obtains the folio with `vm_normal_folio()`, and calls `numa_migrate_check()` at `mm/memory.c:6287`. That function sets `TNF_NO_GROUP` for non-writable folios, `TNF_SHARED` for shared mappings, records the last CPU-PID, counts `NUMA_HINT_FAULTS` and `NUMA_HINT_FAULTS_LOCAL`, and finally returns `mpol_misplaced()` at `mm/memory.c:6331`. This is an important join: explicit policy can veto or redirect automatic migration. `mpol_misplaced()` at `mm/mempolicy.c:3024` only acts when `MPOL_F_MOF` is set; for `MPOL_F_MORON` it calls `should_numa_migrate_memory()` before choosing the current node.

If a target node is chosen, `do_numa_page()` calls `migrate_misplaced_folio_prepare()` and then `migrate_misplaced_folio()`. The latter is defined at `mm/migrate.c:2834`, declared at `include/linux/migrate.h:105`, and has an inline `-EAGAIN` stub at `include/linux/migrate.h:112`. It is not defined in `mm/mempolicy.c`. It builds a one-folio migration list, calls `migrate_pages()` with `alloc_misplaced_dst_folio`, `MIGRATE_ASYNC`, and reason `MR_NUMA_MISPLACED`, counts `NUMA_PAGE_MIGRATE` on success, and records `PGPROMOTE_SUCCESS` when a folio moves from a lower tier to a top tier. The whole block sits under `CONFIG_NUMA_BALANCING`; in the reference build the inline stub is what other code sees.

`should_numa_migrate_memory()` at `kernel/sched/fair.c:2871` is the decision core. It rejects memoryless destination nodes. For folios whose `_last_cpupid` is repurposed as access time, it uses `numa_hint_fault_latency()`, `numa_promotion_adjust_threshold()`, and `numa_promotion_rate_limit()` to implement hotness-based promotion. Otherwise it reads and exchanges the folio's last CPU-PID, allows early private faults, applies a two-stage probabilistic filter for repeated relationships, and consults `group_faults_cpu()` to decide whether a shared folio should follow the group. `task_numa_fault()` at `kernel/sched/fair.c:4142` then updates `numa_faults`, `numa_faults_locality`, and migration counters, and calls `task_numa_placement()` plus `numa_migrate_preferred()` when the retry time has expired. `task_numa_migrate()` at `kernel/sched/fair.c:3444` uses `node_distance()`, task and group weights, and scheduler domains to find a better CPU, ending in `migrate_task_to()` or `migrate_swap()`.

### 17.3.6 Memory tier initialization, promotion, and demotion

`memory_tier_init()` at `mm/memory-tiers.c:904` runs at `subsys_initcall`. It registers the `memory_tiering` bus, allocates `node_demotion` under `CONFIG_NUMA_MIGRATION`, creates `default_dram_type` with `MEMTIER_ADISTANCE_DRAM`, records `default_dram_nodes` as the intersection of `N_MEMORY` and `N_CPU`, and installs `memtier_hotplug_callback()`. `memory_tier_late_init()` at `:697` walks `N_MEMORY` nodes, calls `set_node_memory_tier()` for uninitialized nodes, and then `establish_demotion_targets()`.

`set_node_memory_tier()` at `mm/memory-tiers.c:543` starts with `MEMTIER_ADISTANCE_DRAM`, calls `mt_calc_adistance()` to let registered algorithms override it, finds or allocates a `struct memory_dev_type` with `mt_find_alloc_memory_type()`, adds the node to `memtype->nodes`, calls `find_create_memory_tier()` at `:197`, and publishes the result with `rcu_assign_pointer(pgdat->memtier, memtier)`. `find_create_memory_tier()` rounds the abstract distance down to a `MEMTIER_CHUNK_SIZE` boundary, keeps the tier list sorted, and registers a device whose `nodelist` attribute reports membership.

`establish_demotion_targets()` at `mm/memory-tiers.c:425` first calls `disable_all_demotion_targets()` and waits with `synchronize_rcu()`. For each memory node with a lower tier, it obtains the next tier's nodemask with `get_memtier_nodemask()`, inverts it into a `tier_nodes` skip mask with `nodes_andnot()`, and repeatedly calls `find_next_best_node_in()` at `mm/page_alloc.c:5889` — declared at `mm/internal.h:1176` — with `&tier_nodes` as the skip list, keeping all nodes in the first best-distance group in `node_demotion[node].preferred` as measured by `node_distance()`. It sets `top_tier_adistance` by walking tiers backward until it finds one containing CPUs, because promotion is not allowed from a tier that already has compute. Finally it builds each tier's `lower_tier_mask` by repeatedly removing nodes belonging to higher tiers. `next_demotion_node()` at `:329` chooses randomly among the preferred targets; `node_get_allowed_targets()` at `:302` returns the broader lower-tier mask; `node_is_toptier()` at `:277` compares a node's tier with `top_tier_adistance`.

Reclaim consumes these interfaces, not the other way around. [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md) follows `shrink_node()` and the demotion decision; this chapter owns the mapping from node to tier and from tier to target mask. `numa_demotion_enabled` starts false, so even though the tier graph is built, demotion must be enabled through `/sys/kernel/mm/numa/demotion_enabled` before reclaim uses migration as a pressure outlet. `memtier_hotplug_callback()` at `mm/memory-tiers.c:871` rebuilds the tier and demotion state when a node loses its last memory or gains its first.

HMAT would normally supply performance coordinates. `hmat_init()` at `drivers/acpi/numa/hmat.c:1039` parses SRAT and HMAT subtables, registers targets, calls `hmat_set_default_dram_perf()`, and registers `hmat_calculate_adistance()` with `register_mt_adistance_algorithm()`. `hmat_calculate_adistance()` at `:971` calls `mt_perf_to_adistance()` and returns `NOTIFY_STOP` when it has a result. Because `CONFIG_ACPI_HMAT` is NOT SET in the reference build, this source is not compiled; the default DRAM distance remains in force.

### 17.3.7 Fault handling for explicit misplacement

Explicit policy has its own migration-on-fault route, independent of scanning. When a VMA policy carries `MPOL_F_MOF`, `mpol_misplaced()` compares the folio's node with the policy's desired node. For `MPOL_INTERLEAVE` it uses `interleave_nid()`; for `MPOL_WEIGHTED_INTERLEAVE` it uses `weighted_interleave_nid()`; for `MPOL_LOCAL` it uses `numa_node_id()`; for bind and preferred-many it uses the current node when allowed or the nearest allowed node from `node_zonelist()`. With `MPOL_F_MORON`, it additionally requires `should_numa_migrate_memory()` to approve the move and rewrites the target to the current node. This is how `MPOL_F_NUMA_BALANCING` on a bind policy allows intelligent placement within a set instead of blindly following the zonelist.

The result is consumed in the same `do_numa_page()` path as automatic balancing. That sharing is deliberate: hinting faults are the mechanism, while policy and scheduler heuristics are decision inputs. A reader should not describe "NUMA balancing" as a single function. It is a loop spanning scheduler, page-table protection, fault handling, mempolicy, migration, and statistics.

### 17.3.8 Interleave indexing in detail

Interleave is deceptively simple. For a VMA, the index is a page offset derived from the mapping; for a process policy, it is a counter in `current`. The distinction is encoded by the `ilx` argument passed to `alloc_pages_mpol()`. `NO_INTERLEAVE_INDEX`, defined at `include/linux/mempolicy.h:21`, tells the allocation path that this is not a VMA-relative offset. `vma_alloc_folio_noprof()` passes the index computed by `get_vma_policy()`, while `alloc_frozen_pages_noprof()` passes `NO_INTERLEAVE_INDEX`.

`interleave_nodes()` at `mm/mempolicy.c:2140` implements the process-counter case. It uses `read_mems_allowed_begin()` and `read_mems_allowed_retry()` around a read of `current->il_prev` so that a concurrent cpuset rebind cannot produce a node outside the new allowed set. It then calls `next_node_in()` and stores the selected node. `weighted_interleave_nodes()` at `mm/mempolicy.c:2117` extends this with `current->il_weight`: it selects the next node only when the weight counter is exhausted, then loads the node's weight via `get_il_weight()`. With default weights of one, weighted interleave behaves like ordinary interleave.

`interleave_nid()` at `mm/mempolicy.c:2271` implements the offset-based case. It counts the policy nodes with `nodes_weight(pol->nodes)`, computes `target = ilx % nnodes`, starts at `first_node(pol->nodes)`, and walks `target` steps with `next_node_in()` at `mm/mempolicy.c:2285`. The loop is bounded and falls back to `numa_node_id()` if a concurrent cpuset rebind empties the nodemask mid-walk; the allocator later revalidates against `mems_allowed`. `weighted_interleave_nid()` at `mm/mempolicy.c:2208` performs the same operation over weights: it sums the weights of all policy nodes, reduces `ilx` modulo the total, and walks the nodemask subtracting each node's weight until the target falls inside one node's interval. This is why weights of 2 and 1 produce a 2:1 distribution rather than merely changing an initial counter.

Slab allocations have a related but separate helper. `mempolicy_slab_node()` at `mm/mempolicy.c:2160` starts with `numa_mem_id()` and returns immediately outside task context. In task context it consults `current->mempolicy`: preferred returns the first node, interleave advances `current->il_prev`, weighted interleave advances the weighted counter, bind and preferred-many use `first_zones_zonelist()` against the fallback zonelist, and local returns the current memory node. This is how a process policy influences kernel caches without going through the VMA path.

### 17.3.9 Shared policy lifecycle

Shared mappings need policy state that survives unmap and is visible to all users. `mpol_shared_policy_init()` at `mm/mempolicy.c:3250` initializes a `struct shared_policy` from an existing policy. `mpol_set_shared_policy()` at `mm/mempolicy.c:3290` replaces a range in the radix-like red-black tree, splitting and coalescing `struct sp_node` objects as needed. `sp_lookup()` at `mm/mempolicy.c:2930` and `sp_insert()` at `mm/mempolicy.c:2964` are the tree primitives; `mpol_shared_policy_lookup()` at `mm/mempolicy.c:2985` is what `vm_ops->get_policy()` implementations call from a fault. `sp_free()` at `mm/mempolicy.c:3004` drops the policy reference and the node object.

The lifetime rule is subtle. A shared policy has `MPOL_F_SHARED`, so `mpol_needs_cond_ref()` at `include/linux/mempolicy.h:77` returns true and `get_vma_policy()`'s caller must hold the extra reference until allocation finishes. That is why `vma_alloc_folio_noprof()` calls `mpol_cond_put()` at `mm/mempolicy.c:2575` and why `mpol_misplaced()` calls it at `mm/mempolicy.c:3024`. Treating the returned policy as an unowned pointer would be safe for task and VMA policies but racy for shared policies.

`__mpol_dup()` (reached through the `mpol_dup()` macro) at `mm/mempolicy.c:2864` and `__mpol_equal()` at `mm/mempolicy.c:2888` support VMA splitting and policy replacement. `vma_replace_policy()` duplicates the new policy before installing it, calls the VMA's `set_policy` operation when present, swaps `vma->vm_policy`, and releases the old policy. `mbind_range()` calls it after `vma_modify_policy()` has adjusted VMA boundaries. This ordering is important: the VMA iterator may split a VMA, but the policy object is installed only after the split succeeds.

### 17.3.10 Migration preparation and failure handling

Automatic migration deliberately refuses many folios. `migrate_misplaced_folio_prepare()` at `mm/migrate.c:2769` checks file-backed folios first. An executable file folio that may be mapped by multiple processes is rejected with `-EACCES`, because it is probably a shared library and replicating it per node would waste memory. A dirty file folio is rejected with `-EAGAIN`, because not every filesystem can move dirty folios in asynchronous migration. The destination node is then checked with `migrate_balanced_pgdat()`; if it is nearly full, normal NUMA balancing gives up. In memory-tiering mode, the code instead finds a managed zone and wakes kswapd before returning `-EAGAIN`, linking placement pressure to chapter 16's reclaim path.

Only after those filters does `folio_isolate_lru()` remove the folio from its LRU and `node_stat_mod_folio()` charge `NR_ISOLATED_ANON` or `NR_ISOLATED_FILE`. The comment above `migrate_misplaced_folio()` at `mm/migrate.c:2827` states the contract: the caller must have isolated the folio, the isolation step holds a reference, and the migration function un-isolates or puts back failures before returning. `do_numa_page()` honors this by calling the prepare function while still holding the page-table lock, then dropping that lock before the potentially slow migration.

`migrate_misplaced_folio()` itself builds a one-element list and calls `migrate_pages()` with `alloc_misplaced_dst_folio`. On success it counts `NUMA_PAGE_MIGRATE` and, only for tier promotion, `PGPROMOTE_SUCCESS`. On failure it calls `putback_movable_pages()` and returns `-EAGAIN`. The fault handler then rebuilds the original PTE with `numa_rebuild_single_mapping()` or `numa_rebuild_large_mapping()` and records `TNF_MIGRATE_FAIL` through `task_numa_fault()`. Failure is therefore a first-class signal: it feeds the next scan decision instead of being hidden.

Explicit migration via `mbind()` uses a different reason and a different allocation target. `do_mbind()` calls `migrate_pages()` with `alloc_migration_target_by_mpol()` and `MIGRATE_SYNC`, because an explicit request should complete before the syscall returns. `MPOL_MF_STRICT` turns any remaining failure into `-EIO`. The comment in `strictly_unmovable()` at `mm/mempolicy.c:638-641` explains that strict mode without a move flag fails immediately with `-EIO` when a misplaced page is found. These contrasting policies—asynchronous best effort for balancing, synchronous and optionally strict for user requests—are a direct consequence of the two mechanisms' purposes.

### 17.3.11 ABI details and policy rebinding

The syscall wrappers do more than forward arguments. `kernel_mbind()` at `mm/mempolicy.c:1765` applies `untagged_addr()` to the start address before range validation, which matters on x86-64 address-tagged user pointers. `get_bitmap()` at `mm/mempolicy.c:1660` chooses between `compat_get_bitmap()` and `copy_from_user()` based on `in_compat_syscall()`, then masks unused bits when `maxnode` is not a multiple of `BITS_PER_LONG`. `get_nodes()` at `mm/mempolicy.c:1684` decrements `maxnode`, treats a zero result as an empty nodemask, rejects masks larger than a page, and walks from the high end to ensure that unsupported bits beyond `MAX_NUMNODES` are zero. Those checks are why an invalid nodemask is rejected before any policy object is allocated.

`sanitize_mpol_flags()` at `mm/mempolicy.c:1747` splits the low mode number from high mode flags. This is a single integer ABI: user space passes mode and flags together, while the kernel stores them separately in `struct mempolicy.mode` and `struct mempolicy.flags`. The same function rejects a mode at or above `MPOL_MAX`, rejects simultaneous static and relative flags, and confines `MPOL_F_NUMA_BALANCING` to bind and preferred-many. `do_get_mempolicy()` masks internal flags with `MPOL_MODE_FLAGS` at `mm/mempolicy.c:1251` before returning mode to user space, so internal bits such as `MPOL_F_MORON` never leak through the ABI.

Policy rebinding is the counterpart of cpuset changes. `mpol_rebind_task()` at `mm/mempolicy.c:579` calls `mpol_rebind_policy()` for `current->mempolicy` under the task lock; `mpol_rebind_mm()` at `mm/mempolicy.c:589` takes `mmap_write_lock` and rebinds every VMA policy. For a plain nodemask policy, `mpol_rebind_nodemask()` at `mm/mempolicy.c:529` uses `nodes_remap()` from the old `w.cpuset_mems_allowed` to the new mask and updates that saved mask. A `MPOL_F_STATIC_NODES` policy instead intersects the saved user nodemask with the new mask; a `MPOL_F_RELATIVE_NODES` policy folds and maps the user mask relative to the new allowed set. If the result is empty, the code falls back to the new mask so that allocation does not become impossible. `mpol_rebind_preferred()` at `mm/mempolicy.c:549` only updates the saved cpuset mask, because preferred nodes are compact and need no remapping table.

These rebind rules explain why `struct mempolicy.w` is a union rather than two independent fields. Static and relative policies need to preserve the exact user nodemask; ordinary policies need the mask against which their nodes were interpreted. Reusing one field saves space in a refcounted object that may be duplicated for many VMAs, while the flags determine which interpretation is active. The cgroup machinery that invokes rebind is outside this chapter; see [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md).

## 17.4 Interactions with other chapters

### 17.4.1 Consumer of chapter 13 nodes and zones

Chapter 13 owns `struct pglist_data`, `struct zone`, zonelist construction, folios, and the buddy allocator. This chapter consumes them. `mbind()` and `set_mempolicy()` do not create memory; they set `nid` and nodemask inputs that the page allocator uses while walking the zonelists built by `build_all_zonelists()`. `get_vma_policy()` and `numa_node_id()` decide the preferred node; `first_zones_zonelist()` and `node_zonelist()` decide which zones are eligible. When a folio must move, the actual allocation of a destination folio and the page-table updates are migration machinery, not a new allocator.

The canonical names produced here feed back into chapter 13: node IDs, `cpu_to_node()`, `node_to_cpumask_map[]`, and the distance matrix. When chapter 13 describes a node's `node_zonelists`, it relies on this chapter's explanation of how nodes are discovered and named.

### 17.4.2 Consumer and producer around chapter 16 reclaim

Chapter 16 owns reclaim, swap, and the decision to demote under pressure. This chapter owns the tier graph that reclaim consults. `next_demotion_node()` and `node_get_allowed_targets()` are the handoff points. `numa_demotion_enabled` controls whether reclaim actually attempts migration before swap. The promotion side is different: `migrate_misplaced_folio()` accounts `PGPROMOTE_SUCCESS`, but it is compiled only with automatic balancing. Thus the reference build can demote cold folios when explicitly enabled, but cannot perform access-time-driven promotion through this path.

### 17.4.3 Producer for chapter 05 scheduling

[Chapter 05, Scheduling](05-scheduling.md) owns the scheduler core. Automatic NUMA balancing adds fields and hooks to that core but does not replace it. `task_tick_numa()`, `task_numa_work()`, `task_numa_fault()`, `task_numa_migrate()`, and `struct numa_group` live in `kernel/sched/fair.c`. They consume scheduler domains, runqueues, and migration primitives. The node IDs and distances used by `task_numa_migrate()` are the same canonical values produced by x86 NUMA enumeration. This chapter explains the NUMA-specific layer; chapter 05 explains the scheduling machinery it rides on.

### 17.4.4 Boundary with chapter 26 cgroups

Cpusets constrain which CPUs and memory nodes a task may use. `mpol_set_nodemask()` intersects a requested nodemask with `cpuset_current_mems_allowed`, and `mpol_rebind_task()` and `mpol_rebind_mm()` adjust policies when the allowed set changes. Memory-tier demotion also consults cpuset membership. None of the cgroup data structures, hierarchy rules, or controller internals are repeated here. See [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md) for that ownership.

### 17.4.5 Boundary with process address space and page cache

[Chapter 15, Process address space](15-process-address-space.md) owns VMA layout and fault handling; this chapter explains how a VMA acquires a policy and how a fault consults it. [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md) owns file-backed folio lifecycle; this chapter explains why shared mappings can carry shared policies and why dirty or writeback folios may be poor migration candidates. These boundaries prevent the same page fault from being described three ways.

## 17.5 Required notes

### 17.5.1 Reference build versus source tree

The distinction between "present in the source" and "compiled in the reference kernel" is unusually important here. The reference build is `x86_64_defconfig` plus Kconfig defaults. `CONFIG_NUMA=y`, so `mempolicy.o`, `memory-tiers.o`, node registration, SRAT parsing, and migration are present. `CONFIG_NUMA_BALANCING` is NOT SET, so the hinting scanner, `task_numa_fault()`, the real `migrate_misplaced_folio()`, and the `kernel.numa_balancing` sysctl are absent. This does not make those functions irrelevant to a code-level book; it means readers must know that they describe another configuration, not the default kernel.

### 17.5.2 Conditional branch polarity checked in source

The following polarities were read directly, not inferred from which branch looks larger:

- `include/linux/mempolicy.h:23` opens `#ifdef CONFIG_NUMA`; the full `struct mempolicy` at `:47` is compiled because `CONFIG_NUMA=y`. The `#else` branch with the empty stub at `:188` is not compiled.
- `arch/x86/mm/init_64.c:825` opens `#ifndef CONFIG_NUMA`; its `x86_numa_init()` stub at `:826` is not compiled. The real function at `arch/x86/mm/numa.c:232` is compiled.
- `arch/x86/mm/numa.c:235` and `:239` open `#ifdef CONFIG_ACPI_NUMA` and `#ifdef CONFIG_AMD_NUMA`; both are compiled. `ACPI_NUMA` is selected by `CONFIG_X86_64_ACPI_NUMA`, and `AMD_NUMA` is `def_bool y` with its dependencies satisfied.
- `arch/x86/kernel/cpu/topology.c:353` and `:410` open `#ifdef CONFIG_SMP` and `#ifdef CONFIG_X86_LOCAL_APIC`; both branches are compiled because `CONFIG_SMP=y` and `CONFIG_X86_LOCAL_APIC` is `def_bool y`.
- `arch/x86/kernel/cpu/topology.c:366` opens `#ifdef CONFIG_ACPI_HOTPLUG_CPU`. That symbol IS SET in the reference build: `X86` selects it when `ACPI_PROCESSOR && HOTPLUG_CPU` (`arch/x86/Kconfig:64`), `ACPI_PROCESSOR` is `default y` (`drivers/acpi/Kconfig:303`), and `HOTPLUG_CPU` is `def_bool y` under `SMP` (`arch/x86/Kconfig:2162-2164`). `topology_hotplug_apic()` at `:372` and `topology_hotunplug_apic()` at `:397` are compiled.
- `mm/mempolicy.c:1274` opens `#ifdef CONFIG_NUMA_MIGRATION` (`default y`, `depends on NUMA && MMU`, selects `MIGRATION`, at `mm/Kconfig:668-675`), with the real `do_migrate_pages()` at `:1362` and the `-ENOSYS` stub at `:1499` under `#else` at `:1491`; `CONFIG_MIGRATION` separately gates `mm/migrate.o` at `mm/Makefile:99` and the migration API in `include/linux/migrate.h:54-110` (stubs from `:76`). Both are enabled in the reference build.
- `mm/mempolicy.c:916` opens `#ifdef CONFIG_NUMA_BALANCING`; `change_prot_numa()` is not compiled. The `#else` is not needed because callers are also compiled out.
- `kernel/sched/fair.c:1428` opens the large `CONFIG_NUMA_BALANCING` block. The real `task_tick_numa()` at `:4587` and `task_numa_work()` at `:4280` are not compiled; the empty `task_tick_numa()` at `:4653` is compiled.
- `include/linux/sched/numa_balancing.h:28` selects real declarations; the `#else` stubs at `:37-55` are compiled, including `task_numa_fault()` as a no-op and `should_numa_migrate_memory()` returning true.
- `include/linux/migrate.h:112` opens `#ifdef CONFIG_NUMA_BALANCING`; the inline `migrate_misplaced_folio_prepare()` and `migrate_misplaced_folio()` stubs at `:117` and `:122` are compiled, while the definition at `mm/migrate.c:2834` is not.
- `mm/memory-tiers.c:54` opens `#ifdef CONFIG_NUMA_BALANCING`; the real `folio_use_access_time()` at `:65` is not compiled. `include/linux/mm.h:2775` supplies the compiled inline stub returning false.
- `mm/memory-tiers.c:72` and `:276` open `#ifdef CONFIG_NUMA_MIGRATION` blocks; the real `node_demotion`, `node_is_toptier()`, `node_get_allowed_targets()`, and `next_demotion_node()` are compiled. The empty `establish_demotion_targets()` stub at `mm/memory-tiers.c:522` is not.
- `mm/memory-tiers.c:939-940` nests `CONFIG_NUMA_MIGRATION` and `CONFIG_SYSFS`; the demotion sysfs attribute is compiled because NUMA migration and `CONFIG_SYSFS` are both enabled.
- `mm/memory-tiers.c:912-915` guards only the `node_demotion` allocation with `#ifdef CONFIG_NUMA_MIGRATION`; tier registration itself is unconditional within this file, which is built under `CONFIG_NUMA`.

### 17.5.3 Naming rules for readers

Use "node" for Linux NUMA nodes, "domain" for x86 CPUID topology levels, "tier" for abstract memory performance classes, and "zone" for `ZONE_DMA`, `ZONE_DMA32`, `ZONE_NORMAL`, `ZONE_MOVABLE`, or `ZONE_DEVICE`. A die is not a node; a package is not a node; a tier is not a node. When reading sysfs, `memory_tierN` numbers are derived from abstract distance, not from node IDs. When reading `/sys/devices/system/node/nodeN/`, N is the Linux node ID.

### 17.5.4 Observability without overclaiming

The reference build exposes node topology through sysfs and NUMA statistics through vmstat, but the exact set of automatic-balancing controls is configuration-dependent. `kernel.numa_balancing` exists only in the `CONFIG_NUMA_BALANCING` branch of `kernel/sched/core.c:4878-4888`; with the symbol NOT SET, writing that sysctl is not part of the reference kernel. The debugfs knobs in `kernel/sched/debug.c:731-738` are likewise absent. By contrast, `/sys/kernel/mm/numa/demotion_enabled` is present because `CONFIG_NUMA_MIGRATION` and `CONFIG_SYSFS` are enabled, and tier directories are present because `CONFIG_NUMA` is enabled.

### 17.5.5 Common misreadings

First, `MPOL_DEFAULT` does not mean "use node 0"; it means no explicit policy, which resolves to local allocation or to the task's inherited policy. Second, `MPOL_BIND` restricts the nodemask but still walks zones within allowed nodes; it is not a guarantee that the first node in the mask has free memory. Third, `MPOL_PREFERRED_MANY` differs from `MPOL_PREFERRED`: it keeps a set and uses `home_node` as a starting preference, with a two-pass allocation strategy. Fourth, `migrate_misplaced_folio()` is a migration helper defined in `mm/migrate.c`, not a mempolicy function. Fifth, memory tiers do not automatically imply demotion; `numa_demotion_enabled` is false until changed.

### 17.5.6 Review checklist for source claims

When verifying this material against the tree, check five things in order. First, confirm the config symbol and its state; do not infer activation from a satisfied dependency. Second, locate the definition site, not merely a call site or declaration. Third, read the surrounding preprocessor branch and determine which side the reference build compiles. Fourth, distinguish a user-visible mode flag from an internal flag with the same flags word. Fifth, check whether the data structure being discussed describes topology, policy, statistics, or movement; conflating those roles is the fastest way to produce a plausible but wrong explanation.

The following examples make the checklist concrete. The empty `struct mempolicy` at `include/linux/mempolicy.h:188` is not the definition used here. The real definition is at `:47`. The real `migrate_misplaced_folio()` is at `mm/migrate.c:2834`; `mm/mempolicy.c` only calls it. `CONFIG_NUMA_BALANCING_DEFAULT_ENABLED` being `default y` does not enable balancing without `CONFIG_NUMA_BALANCING`. `CONFIG_ACPI_HMAT` being source-visible does not mean HMAT parsing runs in this kernel. `node_is_toptier()` being compiled does not mean promotion runs; the access-time path depends on automatic balancing. Each statement in this chapter is written so that those distinctions survive a later reader skimming only the function names.

## 17.6 Configuration summary

This table states the exact symbols and reference-build states used in the chapter. "NOT SET" means absent from `arch/x86/configs/x86_64_defconfig` and not supplied by a default or select chain, unless the row says otherwise.

| Symbol | Reference state | Why it matters here |
|---|---|---|
| `CONFIG_NUMA` | `=y` explicitly at `arch/x86/configs/x86_64_defconfig:37`; defined as a `bool` at `arch/x86/Kconfig:1506-1519` with `SMP` and `X86_64` dependencies | Enables node registration, `mempolicy.o`, `memory-tiers.o`, and the full `struct mempolicy`. |
| `CONFIG_SMP` | `=y` at `arch/x86/configs/x86_64_defconfig:31` | Enables the real CPU topology parsing and primary-thread tracking branches. |
| `CONFIG_X86_LOCAL_APIC` | enabled: `def_bool y` at `arch/x86/Kconfig:1102-1104` because `X86_64` is true | Enables APIC-ID-based domain queries and registration. |
| `CONFIG_CPU_SUP_AMD` | enabled: `default y` at `arch/x86/Kconfig.cpu:341-353` | Enables the AMD topology parser. |
| `CONFIG_CPU_SUP_INTEL` | enabled: `default y` at `arch/x86/Kconfig.cpu:314-326` | Enables the Intel extended topology parser. |
| `CONFIG_CPU_SUP_HYGON` | enabled: `default y` at `arch/x86/Kconfig.cpu:354-367` | Enables Hygon topology parsing through the AMD path. |
| `CONFIG_ACPI` | enabled: `default y if X86` at `drivers/acpi/Kconfig:9-16` | Allows ACPI table parsing. |
| `CONFIG_PCI` | `=y` at `arch/x86/configs/x86_64_defconfig:124` | Satisfies dependencies for x86 ACPI NUMA and legacy AMD NUMA. |
| `CONFIG_X86_64_ACPI_NUMA` | enabled: `def_bool y` at `arch/x86/Kconfig:1535-1541` with dependencies satisfied | Selects `ACPI_NUMA` and gives SRAT priority. |
| `CONFIG_ACPI_NUMA` | enabled by the `select ACPI_NUMA` in `CONFIG_X86_64_ACPI_NUMA`; its own `def_bool NUMA && !X86` in `drivers/acpi/numa/Kconfig:2` is not what enables it here | Compiles `drivers/acpi/numa/srat.o`. |
| `CONFIG_AMD_NUMA` | enabled: `def_bool y` at `arch/x86/Kconfig:1524-1533` with dependencies satisfied | Compiles the legacy AMD NUMA fallback. |
| `CONFIG_MEMORY_HOTPLUG` | NOT SET | SRAT hotplug-range marking is not active in the reference build. |
| `CONFIG_ACPI_HMAT` | NOT SET: defaultless `bool` at `drivers/acpi/numa/Kconfig:5-12`, absent from defconfig | `drivers/acpi/numa/hmat.o` is not built; no HMAT performance algorithm is registered. |
| `CONFIG_NODES_SHIFT` | `6` for x86-64 by `default "6" if X86_64` at `arch/x86/Kconfig:1543-1549` | Sets the maximum node count to 64. |
| `CONFIG_MIGRATION` | enabled: a hidden `bool` with only `depends on MMU` (`mm/Kconfig:679-681`); it is selected by `CONFIG_NUMA_MIGRATION` (`default y`, `depends on NUMA && MMU`, `select MIGRATION`, `mm/Kconfig:668-675`), which `NUMA=y` satisfies, and no defconfig line is needed | Compiles `mm/migrate.o`, `node_demotion`, `next_demotion_node()`, and mbind migration. |
| `CONFIG_ARCH_SUPPORTS_NUMA_BALANCING` | enabled by `select ARCH_SUPPORTS_NUMA_BALANCING if X86_64` at `arch/x86/Kconfig:128` (`config ARCH_SUPPORTS_NUMA_BALANCING` at `init/Kconfig:765`) | Satisfies one dependency of automatic balancing but does not enable it. |
| `CONFIG_NUMA_BALANCING` | NOT SET: defaultless `bool` at `init/Kconfig:818-829`, absent from defconfig, no select chain | Automatic balancing source is compiled out in the reference build. |
| `CONFIG_NUMA_BALANCING_DEFAULT_ENABLED` | not effective: `default y` at `init/Kconfig:841-848` but depends on `CONFIG_NUMA_BALANCING`, which is NOT SET | Its "enable on NUMA machines" policy never runs here. |
| `CONFIG_PREEMPT_RT` | NOT SET; the default preemption choice in the defconfig is `CONFIG_PREEMPT_VOLUNTARY=y` at `arch/x86/configs/x86_64_defconfig:7` | Its absence satisfies one dependency of `CONFIG_NUMA_BALANCING`; it still does not make that defaultless bool enabled. |
| `CONFIG_SYSCTL` | enabled: `default y` at `fs/proc/Kconfig:83-92` | Would provide `/proc/sys`, but the `kernel.numa_balancing` entry is still gated by `CONFIG_NUMA_BALANCING`. |
| `CONFIG_SYSFS` | enabled: `default y` at `fs/sysfs/Kconfig:2-5` | Exposes tier directories and `demotion_enabled`. |

There is no `CONFIG_MEMPOLICY`. There is no `CONFIG_MEMORY_TIERS`. Do not add either token to descriptions of the build. `mm/Makefile:87` gates `mempolicy.o` on `CONFIG_NUMA`, and `mm/Makefile:100` gates `memory-tiers.o` on the same symbol.

## 17.7 Further reading

The following official kernel documentation paths are the appropriate next stops; they are kernel-relative and contain no external assets.

- `Documentation/admin-guide/mm/numa_memory_policy.rst` — the user-facing description of policy modes, flags, and `mbind()`/`set_mempolicy()` semantics.
- `Documentation/mm/numa.rst` — the conceptual definition of nodes, zonelists, local allocation, and memoryless nodes.
- `Documentation/admin-guide/mm/numaperf.rst` — NUMA statistics and their interpretation.
- `Documentation/admin-guide/numastat.rst` — the `numastat` tool and per-node counters.
- `Documentation/ABI/testing/sysfs-kernel-mm-numa` — the ABI contract for `demotion_enabled`.
- `Documentation/ABI/testing/sysfs-kernel-mm-memory-tiers` — the ABI contract for `memory_tierN` and `nodelist`.
- `Documentation/admin-guide/mm/memory-hotplug.rst` — node and memory hotplug interactions, relevant when reading `memtier_hotplug_callback()`.
- `Documentation/arch/x86/x86_64/fake-numa-for-cpusets.rst` — x86 NUMA emulation background, useful for understanding why `numa=fake=` exists even though emulation is NOT SET in the reference build.
