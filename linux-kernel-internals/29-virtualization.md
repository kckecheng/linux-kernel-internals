# Chapter 29: Virtualization

This chapter describes how Linux 7.4 on x86_64 exposes hardware virtualization through the host KVM (`CONFIG_KVM` not set) subsystem and how the same kernel acts as a guest consuming virtio devices over PCI, and it labels every mechanism against the reference `arch/x86/configs/x86_64_defconfig` build. This chapter implements its own material and consumes C8 via [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md).

Validated against: Linux 7.4 (x86_64)

## 29.1 Two directions of the same problem

Virtualization appears in the kernel in two directions that are easy to confuse because they share vocabulary but not code paths. In the *host* direction, a privileged kernel turns hardware virtualization extensions into a set of file descriptors and ioctls so that user space can run a guest operating system. The host does not implement a machine by interpreting instructions; it configures the processor to run guest code directly and to trap only the operations that need emulation. In the *guest* direction, the same kernel runs inside a virtual machine and uses paravirtualized devices to get efficient block, network, console, and input I/O. The two directions meet at the virtio specification: a host-side device model and a guest-side driver agree on a shared descriptor format and a notification protocol.

> **Concept anchor (C8):** At the operating-system level, kernel primitives partition and account for resources, and namespaces and cgroups turn those primitives into isolation, giving a workload a scoped view of the system and a bounded share of its capacity. The kernel must implement the partitioning objects, the resource accounting, and the controls that keep one workload from consuming another's share. Chapter 26 owns namespaces and cgroups; see [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md). Virtualization is the strongest form of that isolation: the host kernel partitions a physical machine into guests, each running its own operating system over a private address space and a set of virtual devices, while the guest kernel consumes paravirtualized devices. This chapter explains the mechanisms that create and run that isolated environment and the virtio path that serves it; it does not re-derive the namespace and cgroup objects that provide weaker, same-kernel isolation, which remain owned by chapter 26.

This chapter owns both directions because the boundary between them is where the most common reading errors occur. A reader who sees `arch/x86/kvm/x86.c` in the tree may conclude that the reference kernel can host virtual machines. It cannot: the host path is source-tree capability, not reference-build behavior. A reader who sees no `CONFIG_KVM` line in the defconfig may conclude that virtualization is absent from the kernel entirely. It is not: the guest-side virtio drivers are compiled in and active. Holding both facts in one chapter prevents either mistake.

The host direction is named KVM (`CONFIG_KVM` not set) throughout this book. It is a kernel subsystem whose API is a hierarchy of file descriptors: an open of the system character device yields a system handle, a `KVM_CREATE_VM` ioctl on that handle yields a VM file descriptor, and a `KVM_CREATE_VCPU` ioctl on the VM descriptor yields a vCPU file descriptor. Each layer owns a different scope of state, and the ioctl classes documented in `Documentation/virt/kvm/api.rst` mirror that hierarchy. Running a vCPU is a `KVM_RUN` ioctl on the vCPU descriptor, and the exit condition is delivered through a page shared between kernel and user space.

The guest direction is named virtio. A virtio device is discovered as a PCI function, configured through either a modern capability-based interface or a legacy register interface, and exposed to a class driver through the generic virtio bus. Data moves through virtqueues: ring structures in guest memory whose descriptors the device reads and writes. The guest driver places buffers, writes a queue index to a notification register, and later receives an interrupt that points it at completed buffers. The DMA mappings for those buffers belong to the DMA API and the IOMMU, whose internals are owned by another chapter.

> **Then and now:** The old way to host a second operating system was full binary translation or platform emulation in user space, with the kernel providing little more than memory and threads. Hardware virtualization extensions changed the division of labor: the kernel became a resource manager and trap dispatcher rather than an interpreter, and user space became the device model. On the guest side, emulated devices were once the only option and every I/O operation trapped into the monitor. Virtio replaced that with rings in guest memory and a single kick on the notification path. In Linux 7.4 the host-side implementation is the KVM (`CONFIG_KVM` not set) subsystem described here, and the guest-side implementation is the virtio PCI driver and its class drivers, both present in the reference build.

### 29.1.1 Ownership boundary

This chapter is the single owning definition for the host x86 virtualization structures, the vCPU execution loop, the VMX and SVM world-switch mechanics, guest memory mapping, and the virtio device and queue mechanics. Sibling chapters consume these definitions and link back rather than restating them.

[Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md) owns the description of long mode, the register set, MSRs, and the paging formats that the world switch saves and restores. This chapter names the state that is switched and does not re-derive the architecture. [Chapter 25, IOMMU and DMA](25-iommu-and-dma.md) owns the DMA mapping interface and IOMMU domain management; this chapter states where a virtqueue obtains a DMA mapping and does not explain how the mapping is built.

[Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md) owns interrupt delivery and exception dispatch. This chapter names the interrupt that signals virtio completion and the VM-exit that returns a vCPU to the host, but does not describe how an interrupt descriptor is installed or how an exception is vectored. [Chapter 23, Device model and drivers](23-device-model-and-drivers.md) owns driver binding and the device model; this chapter starts at a probed PCI function and a registered virtio device and does not re-derive the bus match loop. [Chapter 28, Tracing and observability](28-tracing-and-observability.md) owns the trace events and probe mechanisms that can observe a vCPU loop; this chapter does not describe how a record reaches a ring buffer.

The negative boundary is equally important. This chapter does not explain how a folio is allocated, how a spinlock is implemented, how a scheduler picks a task to run, or how a network packet is routed after it leaves the virtio net driver. [Chapter 30, Modules and livepatch](30-modules-and-livepatch.md) consumes the canonical names introduced here — `struct kvm`, `struct kvm_vcpu`, `kvm_vcpu_ioctl()`, `vmx_vcpu_run()`, and `svm_vcpu_run()` — when discussing loadable module namespaces and livepatch target selection; those names are fixed here so that later chapters do not invent aliases.

### 29.1.2 Reference configuration in one paragraph

The source of truth is the Linux 7.4 source tree and the reference configuration is `arch/x86/configs/x86_64_defconfig`. `CONFIG_VIRTUALIZATION` is enabled by `default y` at `arch/x86/kvm/Kconfig:8-10` with no literal defconfig line; that option only reveals the submenu and adds no code. `CONFIG_KVM` is a defaultless tristate at `arch/x86/kvm/Kconfig:48-64`, absent from the defconfig, with no enabled x86 select chain, so `CONFIG_KVM` is not set in the reference build. `CONFIG_KVM_X86` is `def_tristate KVM if (KVM_INTEL != n || KVM_AMD != n)` at `arch/x86/kvm/Kconfig:20-47` and is therefore also not set. `CONFIG_KVM_INTEL` is a defaultless tristate at `arch/x86/kvm/Kconfig:105-115` that depends on `KVM` and `IA32_FEAT_CTL`, and `CONFIG_KVM_AMD` is a defaultless tristate at `arch/x86/kvm/Kconfig:154-163` that depends on `KVM` and either `CPU_SUP_AMD` or `CPU_SUP_HYGON`; both are absent from the defconfig and not set. On the guest side the picture is the opposite: `CONFIG_VIRTIO_PCI=y` at `arch/x86/configs/x86_64_defconfig:227` selects `VIRTIO_PCI_LIB` and `VIRTIO` at `drivers/virtio/Kconfig:50-54`, and `CONFIG_VIRTIO_BLK=y`, `CONFIG_VIRTIO_NET=y`, `CONFIG_VIRTIO_CONSOLE=y`, and `CONFIG_VIRTIO_INPUT=y` appear at lines 134, 156, 181, and 228. `CONFIG_HYPERVISOR_GUEST=y` at line 32 and `CONFIG_PARAVIRT=y` at line 33 provide guest-side paravirtualization context and must not be conflated with the host path. Section 29.9 records every state with evidence.

The practical consequence is stated once here and then assumed: the host KVM (`CONFIG_KVM` not set) code is real, maintained, and described in this chapter as source-tree capability, but it is not compiled in the reference build, the system call surface it would create is not present, and no device node for it can be used. Every claim about host execution below is a claim about what the 7.4 source implements when the option is enabled, not a claim about the reference build. Guest virtio claims, by contrast, describe active reference-build behavior.

## 29.2 The host API and its object hierarchy

### 29.2.1 Ioctl classes and descriptor layers

The API described in `Documentation/virt/kvm/api.rst` is a set of ioctls issued to three kinds of file descriptor. System ioctls query global capability and create VMs. VM ioctls set the memory layout, create vCPUs and devices, and control VM-wide state. vCPU ioctls set registers, inject interrupts, and run the guest. The split matters because the kernel stores each class of state in a different object and protects it with different locks.

The system handle is an anonymous inode created when the character device is opened. The VM descriptor is another anonymous inode whose `private_data` points to a `struct kvm`. The vCPU descriptor is a third anonymous inode whose `private_data` points to a `struct kvm_vcpu`. All three are created with `anon_inode_getfile()` variants, so no persistent filesystem nodes are required for the VM or vCPU objects. The only persistent node in the design is the system character device, and that node is not created when `CONFIG_KVM` is not set.

`kvm_dev_ioctl_create_vm()` at `virt/kvm/kvm_main.c:5616` is the system-ioctl entry for VM creation. It reserves a file descriptor with `get_unused_fd_flags(O_CLOEXEC)`, calls `kvm_create_vm(type, fdname)`, wraps the result in an anonymous file with `anon_inode_getfile(__stringify(KVM_DEV_NAME) "-vm", &kvm_vm_fops, kvm, O_RDWR)` at `virt/kvm/kvm_main.c:5635`, and installs the descriptor with `fd_install()`. The error paths are ordered so that the file's release callback owns the final reference once `f_op` is set; the comment at `virt/kvm/kvm_main.c:5643-5648` explains why `kvm_put_kvm()` must not be called directly after that point. A uevent is emitted through `kvm_uevent_notify_change()` before the descriptor becomes visible.

### 29.2.2 VM creation and initialization

`kvm_create_vm()` at `virt/kvm/kvm_main.c:1130` is the constructor. It allocates the architecture-specific VM object with `kvm_arch_alloc_vm()`, grabs a reference to the creating task's address space with `mmgrab(current->mm)`, and stores it in `kvm->mm`. That mm is the user space whose memory the guest will use; the identity check in `kvm_vcpu_ioctl()` later rejects ioctls from a different address space.

The function then initializes the locks that the rest of the chapter refers to: `kvm->lock` guards vCPU creation and some VM-wide lists, `kvm->slots_lock` guards memory slot updates, `kvm->slots_arch_lock` guards architecture-specific slot fields, and `kvm->mn_invalidate_lock` serializes MMU notifier invalidation. The two SRCU domains `kvm->srcu` and `kvm->irq_srcu` are initialized with `init_srcu_struct()`; the first protects memory slot dereferences during vCPU execution and the second protects IRQ routing reads. `xa_init(&kvm->vcpu_array)` prepares the xarray that maps a dense index to each vCPU pointer.

Memory slot storage is allocated statically inside the VM object. The loop over `kvm_arch_nr_memslot_as_ids(kvm)` initializes two sets per address space in `kvm->__memslots[i][j]`: each `struct kvm_memslots` gets an empty `hva_tree` and `gfn_tree`, an initialized `id_hash`, a distinct `node_idx`, and a generation seeded with the address-space index. `rcu_assign_pointer(kvm->memslots[i], &kvm->__memslots[i][0])` publishes the first set as active. The double-buffering is the mechanism that makes slot updates atomic: a writer fills the inactive set and flips the RCU pointer while readers continue on the active set.

I/O buses are allocated one per `KVM_NR_BUSES` and published with `rcu_assign_pointer()`. Then `kvm_arch_init_vm()` performs architecture setup and `kvm_enable_virtualization()` enables the hardware virtualization extension. The latter is a refcounted, system-wide operation guarded by `kvm_usage_lock`: the first VM increments `kvm_usage_count` from zero, calls `kvm_arch_enable_virtualization()`, and sets up the CPU hotplug state so that CPUs entering online state enable the extension; later VMs only increment the count. The ordering is deliberate: architecture state must exist before hardware is enabled, and error labels unwind each step in reverse.

### 29.2.3 vCPU creation

`kvm_vm_ioctl_create_vcpu()` at `virt/kvm/kvm_main.c:4274` creates one virtual CPU. It validates the requested id against `KVM_MAX_VCPU_IDS`, takes `kvm->lock`, and rejects the request if `created_vcpus` has reached `max_vcpus`. It calls `kvm_arch_vcpu_precreate()` while still holding the lock, then increments `created_vcpus` and releases it. The increment happens before allocation so that concurrent creators cannot both pass the capacity check.

The vCPU object comes from `kmem_cache_zalloc(kvm_vcpu_cache, GFP_KERNEL_ACCOUNT)`, and a separate page is allocated for `vcpu->run`. The `BUILD_BUG_ON(sizeof(struct kvm_run) > PAGE_SIZE)` at `virt/kvm/kvm_main.c:4314` ensures the shared communication page fits exactly one page. `kvm_vcpu_init()` sets the generic fields, and `kvm_arch_vcpu_create()` performs architecture setup. If a dirty ring size was configured, `kvm_dirty_ring_alloc()` allocates the ring for that vCPU.

Publication is the last step. The function takes `kvm->lock` again, checks with `kvm_get_vcpu_by_id()` that no vCPU with that id was inserted concurrently, assigns `vcpu->vcpu_idx` from `atomic_read(&kvm->online_vcpus)`, and inserts the pointer into `kvm->vcpu_array` with `xa_insert()`. The `online_vcpus` counter is incremented only after the pointer is reachable, which is why the comment at `virt/kvm/kvm_main.c:4349-4364` pairs that increment with an `smp_wmb()`. A file descriptor is then created for the vCPU and returned to user space.

### 29.2.4 The shared run page

`struct kvm_run` at `include/uapi/linux/kvm.h:224` is the communication page between the vCPU thread and the kernel. It is allocated by the kernel and mapped into user space, so neither side copies the whole structure on every transition. The head of the structure contains the control fields: `request_interrupt_window`, an immediate-exit hint, `exit_reason`, `ready_for_interrupt_injection`, `if_flag`, `flags`, `cr8`, and `apic_base`. The bulk of the structure is a union whose active member is selected by `exit_reason`.

For x86_64 the members that matter most are the I/O exit, which carries `direction`, `size`, `port`, `count`, and `data_offset`; the MMIO exit, which carries `phys_addr`, an eight-byte `data` array, `len`, and `is_write`; the debug exit with its architecture-specific payload; and the hypercall exit with a number and six arguments. The union means the page is interpreted differently after each exit; user space must read `exit_reason` first. `KVM_EXIT_UNKNOWN` is written at the top of the vCPU loop so that a stale reason from an earlier exit cannot be mistaken for a fresh one.

`struct kvm_userspace_memory_region` at `include/uapi/linux/kvm.h:30` is the other important user-facing structure. It carries a `slot` number, `flags`, `guest_phys_addr`, `memory_size`, and `userspace_addr`. The flags visible to user space include `KVM_MEM_LOG_DIRTY_PAGES`, `KVM_MEM_READONLY`, and `KVM_MEM_GUEST_MEMFD`; bits above bit fifteen are reserved for kernel use. A second structure, `kvm_userspace_memory_region2`, extends it with guest-memfd fields for `KVM_SET_USER_MEMORY_REGION2`.

### 29.2.5 Ioctl dispatch and object lifetime

The three descriptor layers are not only a namespace convenience; they determine which object the kernel can safely touch at each step. A system ioctl creates a VM and never holds a vCPU pointer. A VM ioctl may create vCPUs, set memory slots, and install device routes, but it does not run guest code. A vCPU ioctl is the only class that can enter the guest, and it is serialized with `vcpu->mutex` for exactly that reason. The separation is visible in the `private_data` of each anonymous inode and in the three file-operations tables: `kvm_vm_fops` and the vCPU file-operations table each decode only their own ioctl class.

The lifetime chain runs in the opposite direction from creation. Closing a vCPU descriptor releases the vCPU reference and removes its pointer from `kvm->vcpu_array`. Closing the VM descriptor eventually calls the architecture destroy path and drops the mm reference taken by `mmgrab()` in `kvm_create_vm()`. Closing the system descriptor does not destroy VMs, because each VM descriptor holds its own reference. This is why a user-space virtual machine monitor can close the system handle immediately after creating a VM and still run the guest. The `refcount_t users_count` field in `struct kvm` and the file release callbacks implement that ownership graph.

The API also defines a class of device ioctls on a VM descriptor, which create a `KVM_CREATE_DEVICE` handle for emulated devices that live in the kernel rather than in user space. Those devices are attached to the VM's I/O buses and participate in the same exit handling as port and MMIO emulation. They do not change the ownership model: the device descriptor is a fourth anonymous inode, and its lifetime is nested under the VM. `Documentation/virt/kvm/api.rst` is the authority on the exact ioctl numbers and the classes that accept them; this chapter refers to the classes rather than reproducing the table.

A practical consequence of the layering is that a vCPU cannot outlive its VM and cannot be created before the VM's memory layout is usable. `kvm_arch_vcpu_precreate()` is called before the vCPU object is allocated so the architecture can reject a nonsensical id or state. Conversely, a memory slot change while a vCPU is running is safe because slot reads are protected by SRCU and the slot sets are double-buffered. The two mechanisms together let a monitor hot-plug memory without stopping the vCPU thread, which is the basis for several management workflows.

## 29.3 Key data structures

### 29.3.1 The VM object

`struct kvm` at `include/linux/kvm_host.h:757` is the VM. Its first field is either an `mmu_lock` rwlock or spinlock depending on `KVM_HAVE_MMU_RWLOCK`; the two server-class MMU modes prefer the rwlock because a page-fault path can take it for read. `slots_lock` and `slots_arch_lock` guard memory slot state, and the comment at `include/linux/kvm_host.h:765-774` explains why the architecture lock must be taken under `slots_lock` or inside a SRCU read section: taking it in the wrong order would deadlock against `kvm_swap_active_memslots()`.

The object holds `mm`, the user-space address space, and `nr_memslot_pages`, the total number of pages backing slots. The two slot sets are `struct kvm_memslots __memslots[KVM_MAX_NR_ADDRESS_SPACES][2]`, with the currently active set referenced through the RCU-protected `memslots[]` array. `vcpu_array` is the xarray of vCPU pointers, and `created_vcpus`, `online_vcpus`, and `max_vcpus` track creation and capacity. `buses[KVM_NR_BUSES]` holds the RCU-protected I/O buses used for port and MMIO emulation.

The remainder of the object groups state that is now largely generic: IRQ routing and IRQFD lists under `CONFIG_HAVE_KVM_IRQCHIP`, the `mmu_notifier` and its invalidation sequence under `CONFIG_KVM_GENERIC_MMU_NOTIFIER`, a coalesced MMIO ring under `CONFIG_KVM_MMIO`, a `srcu_struct` for slot lifetime and another for IRQ routing, and the architecture-specific `struct kvm_arch arch` field. `vm_bugged` and `vm_dead` are terminal states set when the kernel detects that the VM can no longer be trusted or has been torn down; `kvm_vcpu_ioctl()` checks `vm_dead` before doing any work.

### 29.3.2 The vCPU object

`struct kvm_vcpu` at `include/linux/kvm_host.h:329` is the unit of execution. It begins with a back pointer to `struct kvm` and, when `CONFIG_PREEMPT_NOTIFIERS` is set, a preempt notifier used by the scheduler integration. `vcpu_id` is the id chosen by user space, while `vcpu_idx` is the dense index into `kvm->vcpu_array`; keeping both avoids assuming that ids are contiguous. `mode`, `requests`, and `guest_debug` hold the run state, the pending bitmask of vCPU requests, and debug configuration.

The `mutex` serializes vCPU ioctls, and `run` points to the shared `struct kvm_run` page. `rcuwait wait` is the wait object used when the vCPU blocks; `pid` and `pid_lock` identify the user thread currently executing it, which matters for directed yield and for the pid-change check in `kvm_vcpu_ioctl()`. `halt_poll_ns` is the per-vCPU halt-polling budget, with a VM-wide maximum in `struct kvm`. The MMIO fragment array under `CONFIG_HAS_IOMEM` supports instructions that cross more than one page or access more than eight bytes.

The flags `wants_to_run`, `preempted`, `ready`, and `scheduled_out` describe scheduling state used by halt-polling and yield logic. `last_used_slot` caches the most recently used memory slot together with the slot generation that validates it; the comment at `include/linux/kvm_host.h:395-402` notes that generation wraparound is not a practical concern. The object ends with `struct kvm_vcpu_arch arch`, `struct kvm_vcpu_stat stat`, a dirty ring, and the `last_used_slot`/`last_used_slot_gen` pair at `include/linux/kvm_host.h:403-404`.

### 29.3.3 Architecture-specific state

`struct kvm_arch` at `arch/x86/include/asm/kvm_host.h:1160` is embedded in every `struct kvm`. Its first group manages MMU pages: `n_requested_mmu_pages`, `n_max_mmu_pages`, `indirect_shadow_pages`, `mmu_valid_gen`, `mmu_page_hash`, and `active_mmu_pages`. `vm_type` selects the VM class, and `has_private_mem`, `has_protected_page_tables`, and `has_protected_state` describe memory and state protection. `shadow_mmio_value` and `noncoherent_dma_count` support MMIO emulation and noncoherent DMA handling. The PIC, IOAPIC, and PIT pointers under `CONFIG_KVM_IOAPIC`, the APIC map and its RCU publication, and `apicv_inhibit_reasons` with its `apicv_update_lock` cover interrupt controller virtualization. `wall_clock`, `kvmclock_offset`, and the TSC locks hold the timekeeping state that the guest reads through paravirtualized clocks.

`struct kvm_vcpu_arch` at `arch/x86/include/asm/kvm_host.h:715` is embedded in every `struct kvm_vcpu`. Registers are held in `regs[NR_VCPU_GENERAL_PURPOSE_REGS]` plus the separate `rip` field (`arch/x86/include/asm/kvm_host.h:720-721`), with `regs_avail` and `regs_dirty` bitmaps; the comment at `arch/x86/include/asm/kvm_host.h:716-719` requires all register access to go through the register accessor functions because the bitmaps are the authority on which values are current. Control registers `cr0`, `cr2`, `cr3`, `cr4`, `cr8`, `efer`, and `hflags` follow, along with the guest-owned masks that decide which bits the guest may write without a trap. `apic_base`, `apic`, and the EOI exit map support the local APIC. The paging block is the important part for this chapter: `mmu` points at the active `struct kvm_mmu`, `root_mmu` is the non-nested context for the first-level guest, `guest_mmu` is the L1 TDP context used when running nested, and the two `struct kvm_pagewalk` contexts `ngpa_walk` and `gva_walk` hold the pagewalk state for nested-physical and guest-virtual translations (`arch/x86/include/asm/kvm_host.h:762-774`).

`struct kvm_mmu` at `arch/x86/include/asm/kvm_host.h:501` is the translation engine. Its first members are the function pointers `page_fault` and `sync_spte`, followed by `w`, a pointer to the `struct kvm_pagewalk` that abstracts the current paging mode (`arch/x86/include/asm/kvm_host.h:487-499`): `get_guest_pgd`, `get_pdptr`, `inject_page_fault`, and `gva_to_gpa`, together with the mode's `cpu_role` and its `struct kvm_page_format fmt` (`:443-461`), which holds the reserved-bit masks, `pkru_mask`, and `permissions[16]` indexed by page-fault error-code bits. `page_fault` and `sync_spte` are the dispatch points that change when the MMU role changes; a page fault calls through them rather than branching on every mode. `root` and `mirror_root_hpa` identify the active root table, `root_role` encodes the role bits that determine which table format is in use, and `prev_roots` keeps recently used roots alive to avoid repeated rebuilds. The root pointer set holds `pae_root`, `pml4_root`, and `pml5_root` for the active long-mode paging depth, and the closing `fmt` member describes the bits that must be zero in shadow entries.

### 29.3.4 Memory slots

`struct kvm_memory_slot` at `include/linux/kvm_host.h:597` describes one contiguous guest-physical range. `base_gfn` is the starting guest frame number, `npages` is the length, and `userspace_addr` is the host virtual address of the backing memory. `dirty_bitmap` points to a bitmap with one bit per page, allocated only when dirty logging is enabled. `as_id` selects the address space, `id` is the slot number within it, and `flags` records properties such as `KVM_MEM_LOG_DIRTY_PAGES`. The `id_node`, `hva_node`, and `gfn_node` link the slot into three indexes: a hash by id, an interval tree by host virtual address, and a tree by guest frame number. The two copies of each node support the double-buffered slot sets. `arch` is the architecture-specific slot data, and `gmem` under `CONFIG_KVM_GUEST_MEMFD` holds a guest-memfd file and offset.

`struct kvm_memslots` at `include/linux/kvm_host.h:740` is one complete slot set. `generation` is incremented on every swap and is stored in each vCPU's cached slot reference so that a stale cache can be detected without a lock. `last_used_slot` is an atomic hint for the common case. `hva_tree` is an `rb_root_cached`, `gfn_tree` is an `rb_root`, and `id_hash` is a seven-bit hashtable whose comment at `include/linux/kvm_host.h:744-748` explains that seven bits match the old fixed-size array for 512 slots while using less memory for smaller VMs. `node_idx` records which of the two sets this object occupies.

### 29.3.5 Vendor-specific vCPU objects

`struct vcpu_vmx` at `arch/x86/kvm/vmx/vmx.h:206` embeds `struct kvm_vcpu` as its first member, so `to_vmx()` is a container-of conversion. `vt` holds the shared VT state, `fail` records a failed VM entry, and `idt_vectoring_info` records an event that was pending at VM-exit. The user-return MSR array supports MSRs that must be restored when returning to user mode. `loaded_vmcs` points at the VMCS currently in use: for a non-nested guest it is `vmcs01`, and for a nested guest it points at a different VMCS. This indirection is why the world-switch code never assumes a single VMCS.

`struct vcpu_svm` at `arch/x86/kvm/svm/svm.h:282` has the same embedding pattern with `struct kvm_vcpu` first. `vmcb` is a shorthand pointer to the current VMCB, `vmcb01` is the always-valid control block, and `current_vmcb` selects between it and the nested VMCB. `asid` is the address-space identifier loaded into the VMCB before entry. `msrpm` points at the MSR permission bitmap, `virt_spec_ctrl` holds guest-controlled speculative-control bits, and `nested` holds nested-state bookkeeping. `nmi_masked` and `awaiting_iret_completion` implement NMI blocking semantics that hardware does not provide directly.

The two structures are private to their vendors. Generic x86 code never dereferences them; it calls through the `struct kvm_x86_ops` table at `arch/x86/include/asm/kvm_host.h:1510`. The dispatch macro `kvm_x86_call(func)` is defined at `arch/x86/include/asm/kvm_host.h:1809` as `static_call(kvm_x86_##func)`, which means the indirect call is patched into a direct call at boot once the vendor is selected. The SVM table assigns `.vcpu_run = svm_vcpu_run` at `arch/x86/kvm/svm/svm.c:5547`; the VMX table assigns `vt_op(vcpu_run)` at `arch/x86/kvm/vmx/main.c:1063`, which resolves to `vmx_vcpu_run()` at `arch/x86/kvm/vmx/main.c:159`.

## 29.4 vCPU execution

### 29.4.1 The run ioctl

`kvm_vcpu_ioctl()` at `virt/kvm/kvm_main.c:4532` is the entry point for all vCPU operations. It first checks that the caller's address space is the one stored in the VM and that the VM is not dead, then validates the ioctl type. It waits for the vCPU to become online with `kvm_wait_for_vcpu_online()` because the vCPU may not yet be reachable through `vcpu_array`. **Since 7.4:** It offers unlocked ioctls to the architecture with `kvm_arch_vcpu_unlocked_ioctl()` at `virt/kvm/kvm_main.c:4560` (implemented for x86 at `arch/x86/kvm/x86.c:4403`) before taking `vcpu->mutex`; an architecture handler that does not recognize the request returns `-ENOIOCTLCMD` so the generic, mutex-serialized switch can proceed. The unlocked hook replaced the older asynchronous vCPU ioctl interface and keeps the same purpose: letting selected vCPU ioctls run without blocking on a vCPU that is executing guest code.

For `KVM_RUN` the function checks that `arg` is zero, detects a thread change by comparing `vcpu->pid` with the current pid, and calls `kvm_arch_vcpu_run_pid_change()` when the executing thread changed. It records the new pid under `pid_lock`, sets `vcpu->wants_to_run` from the immediate-exit hint, and calls `kvm_arch_vcpu_ioctl_run()`. After the run returns it clears `wants_to_run` and emits the userspace-exit trace event. The pid bookkeeping is the reason a vCPU can be migrated between host threads without losing its identity.

### 29.4.2 Architecture run setup and teardown

`kvm_arch_vcpu_ioctl_run()` at `arch/x86/kvm/x86.c:8971` is the architecture wrapper. It calls `kvm_mmu_post_init_vm()` to finish any deferred MMU initialization, then `vcpu_load()` to make the vCPU current on this CPU, `kvm_sigset_activate()` to apply the signal mask, and `kvm_load_guest_fpu()` to save the host FPU state and load the guest's. It takes the vCPU SRCU read lock, which is the lifetime guarantee for memory slot pointers for the whole run.

The function handles the `KVM_MP_STATE_UNINITIALIZED` case by blocking the vCPU until an INIT arrives, validates that the register bitmasks in `struct kvm_run` contain only fields the kernel understands, and calls `sync_regs()` when user space marked registers dirty. It converts a user-set pending exception into a pending VM-exit when running a nested guest and the first-level guest wants to intercept that exception. If a previous exit left a `complete_userspace_io` callback, it calls it instead of entering the guest; this is how I/O and MMIO exits resume after user space has emulated the instruction.

The call chain into execution is `kvm_x86_vcpu_pre_run()`, then `vcpu_run()`, then the unwind sequence. On exit the function restores guest FPU state with `kvm_put_guest_fpu()`, stores registers back into `struct kvm_run` with `store_regs()`, saves exit metadata with `post_kvm_run_save()`, releases the SRCU read lock, deactivates the signal mask, and calls `vcpu_put()`. The symmetry matters: every resource acquired at the top is released on every exit path, including error paths.

### 29.4.3 The outer loop

`vcpu_run()` at `arch/x86/kvm/x86.c:8721` is the loop that user space enters once per `KVM_RUN`. It writes `KVM_EXIT_UNKNOWN` into `exit_reason` and then loops. At the top of each iteration it clears `at_instruction_boundary`, a flag that tells the TLB-flush logic whether the current point is safe with respect to partially emulated instructions. If `kvm_vcpu_running()` says the vCPU is runnable it calls `vcpu_enter_guest()`; otherwise it calls `vcpu_block()`.

A return value less than or equal to one breaks the loop and becomes the ioctl result. A positive value means the guest was re-entered and the loop continues. Between iterations the loop clears the `KVM_REQ_UNBLOCK` request, injects pending paravirtualized events, checks for a pending timer and injects it, and honors a user-space request for an interrupt window by setting `KVM_EXIT_IRQ_WINDOW_OPEN` and breaking. Finally, if work is pending for the transition to guest mode, it temporarily drops the SRCU read lock, calls `kvm_xfer_to_guest_mode_handle_work()`, and reacquires the lock. That temporary drop is why the SRCU lock is taken around the whole run rather than around each entry.

### 29.4.4 The inner loop and vCPU requests

`vcpu_enter_guest()` at `arch/x86/kvm/x86.c:8133` prepares a single entry attempt. Its first block services pending vCPU requests. `kvm_request_pending()` checks the `requests` bitmask, and `kvm_check_request()` tests and clears individual bits. The handled bits include `KVM_REQ_VM_DEAD`, `KVM_REQ_GET_NESTED_STATE_PAGES`, `KVM_REQ_MMU_FREE_OBSOLETE_ROOTS`, `KVM_REQ_MIGRATE_TIMER`, `KVM_REQ_MASTERCLOCK_UPDATE`, `KVM_REQ_GLOBAL_CLOCK_UPDATE`, `KVM_REQ_CLOCK_UPDATE`, `KVM_REQ_MMU_SYNC`, `KVM_REQ_LOAD_MMU_PGD`, `KVM_REQ_TLB_FLUSH`, and `KVM_REQ_STEAL_UPDATE`. The order is significant: the comment before the TLB bits explains that servicing a flush of all entries also clears a pending flush of current entries, so the all-flush check must come first.

`KVM_REQ_TLB_FLUSH` calls `kvm_vcpu_flush_tlb_all()`, and `kvm_service_local_tlb_flush_requests()` handles the finer-grained variants. These requests are how another thread asks a running vCPU to invalidate state without taking its mutex; the request bitmask is the cross-thread channel. `Documentation/virt/kvm/vcpu-requests.rst` describes the API as a set of checks, tests, clears, and a wake mechanism, which is exactly the shape used here. `KVM_REQ_TRIPLE_FAULT` produces `KVM_EXIT_SHUTDOWN`, and `KVM_REQ_REPORT_TPR_ACCESS` produces an exit to user space.

After requests are serviced the function enters an inner `for (;;)` loop at `arch/x86/kvm/x86.c:8446`. It asserts that APIC virtualization state is consistent with the APIC mode, then calls `kvm_x86_call(vcpu_run)(vcpu, run_flags)` at `arch/x86/kvm/x86.c:8456`. A result of `EXIT_FASTPATH_REENTER_GUEST` means the exit was handled entirely in the kernel and the loop should re-enter without going back to user space; any other result breaks the loop. Between re-entries the function synchronizes the posted-interrupt register file with `kvm_x86_call(sync_pir_to_irr)`, checks `kvm_vcpu_exit_request()`, clears `run_flags`, and increments `exits` for slow-path exits. After the loop it handles debug-register restoration, calls the vendor `handle_exit` with `kvm_x86_call(handle_exit)(vcpu, exit_fastpath)` at `arch/x86/kvm/x86.c:8581`, and returns a value that tells the outer loop whether to continue or exit to user space.

The two nested loops are the core of the execution model. The inner loop is the fast path: exit and re-enter without user space. The outer loop is the slow path: return to user space with a reason in `struct kvm_run`. Anything that the kernel can handle itself — a TLB flush, a timer injection, a posted-interrupt synchronization — stays in the inner loop. Anything that needs a device model — port I/O, MMIO, a hypercall — exits to the outer loop and becomes a `KVM_RUN` return.

### 29.4.5 Blocking, halt polling, and wakeups

When `kvm_vcpu_running()` reports that the vCPU is not runnable, `vcpu_run()` calls `vcpu_block()` instead of `vcpu_enter_guest()`. The common case is a guest that executed a halt instruction and has no pending event. `struct kvm_vcpu` carries `rcuwait wait` for this path, and `kvm_vcpu_block()` is the generic blocking primitive that waits on it. A blocked vCPU consumes no host CPU time until something wakes it. The wake source can be an injected interrupt, a posted interrupt from another vCPU, a timer expiration, or a user-space ioctl that changes vCPU state.

Halt polling is the optimization that avoids the block-and-wake pair for short idle periods. Instead of sleeping immediately after a halt, the vCPU spins for a bounded number of nanoseconds, rechecking `kvm_vcpu_has_events()` for a pending event. The per-vCPU budget lives in `halt_poll_ns`, and the VM-wide cap lives in `struct kvm` as `max_halt_poll_ns` with `override_halt_poll_ns` deciding whether the cap applies. The tunables are exposed through module parameters and per-VM attributes; `Documentation/virt/kvm/halt-polling.rst` describes the policy and its trade-off. A longer poll reduces wake latency for a busy guest but burns host CPU on an idle one, which is why both a per-vCPU and a global control exist.

The `wants_to_run` flag interacts directly with this path. `kvm_vcpu_ioctl()` sets it from the immediate-exit hint before calling `kvm_arch_vcpu_ioctl_run()` and clears it afterward. `kvm_arch_vcpu_ioctl_run()` checks it again after register synchronization and before entering the loop; if the flag was cleared by a signal or a concurrent request, the run returns `-EINTR` without executing guest code. The `KVM_REQ_UNBLOCK` bit cleared at the top of each outer-loop iteration is the complementary signal: it lets another thread release a vCPU that is blocked in the halt path.

Steal time accounting is another reason the loop distinguishes running from blocked. `KVM_REQ_STEAL_UPDATE`, serviced in `vcpu_enter_guest()` at `arch/x86/kvm/x86.c:8227`, calls `record_steal_time()` (`arch/x86/kvm/x86.c:2059`) to report how long the vCPU was ready but not scheduled on a host CPU. The guest reads that value through a paravirtualized clock page. This is a consumer of the scheduler's accounting rather than a re-derivation of scheduling policy: [Chapter 5, Scheduling](05-scheduling.md) owns the runqueue mechanics, and this chapter names only the point where the vCPU loop samples the result.

**Since 7.4:** Linux 7.4 adds a guest-side consumer of that signal in `drivers/virt/steal_governor.c:1-11`: the `steal_governor` driver periodically computes steal time and adjusts the preferred CPU mask used by the workload so that vCPU preemption is reduced in paravirtualized environments. Its Kconfig entry `CONFIG_STEAL_GOVERNOR` at `drivers/virt/Kconfig:44-59` is a `default m` tristate depending on `PARAVIRT && SMP` and selecting `PREFERRED_CPU`, and it points to `Documentation/driver-api/steal-governor.rst` for the policy thresholds. Because `VIRT_DRIVERS` is not enabled in `arch/x86/configs/x86_64_defconfig`, this driver is source-tree capability rather than reference-build behavior, like the host KVM path it complements.

## 29.5 VMX and SVM world switches

**Hardware context: root and non-root operation.** [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md) §2.1 establishes the ordinary privilege model: rings 0 through 3 with the current privilege level (CPL) encoded in CS, descriptor privilege level (DPL) checks on control transfers, and the `_PAGE_USER` page-table bit guarding data access. Hardware virtualization does not replace that model; it adds a mode *beneath* it. On Intel VMX the processor executes either in VMX root operation (the host, where the hypervisor and host kernel run) or in VMX non-root operation (the guest). AMD SVM calls the two states host mode and guest mode. `vmx_enable_virtualization_cpu()` at `arch/x86/kvm/vmx/vmx.c:3019` enables VMX root operation on a CPU through `x86_virt_get_ref(X86_FEATURE_VMX)` (replacing the older kvm_cpu_vmxon() helper), and the vendor entry points `vmx_vcpu_run()` at `arch/x86/kvm/vmx/vmx.c:7359` and `svm_vcpu_run()` at `arch/x86/kvm/svm/svm.c:4626` cross from host into guest execution and back (§§29.5.2–29.5.3).

The central reason a guest operating system can run its own ring-0 code without owning the machine is that non-root mode still implements four privilege rings, but constrains what ring 0 is allowed to do. Guest user programs run at CPL 3 and the guest kernel at CPL 0, using the guest's own page tables and IDT, so ordinary guest instructions and even most privileged guest operations execute natively without host involvement. At the same time, the host configures a control block to make selected operations leave non-root mode. On VMX, `arch/x86/include/asm/vmx.h` defines primary processor-based controls such as `CPU_BASED_UNCOND_IO_EXITING` (line 62), `CPU_BASED_USE_IO_BITMAPS` (line 63), `CPU_BASED_USE_MSR_BITMAPS` (line 65), `CPU_BASED_HLT_EXITING` (line 49), and `CPU_BASED_CR3_LOAD_EXITING` (line 54), plus secondary controls such as `SECONDARY_EXEC_ENABLE_EPT` (line 76). On SVM, `arch/x86/include/asm/svm.h` defines intercept bits including `INTERCEPT_CR0_WRITE` (line 31), `INTERCEPT_INTR` (line 55), and `INTERCEPT_VMRUN` (line 88). When guest software hits a configured condition, the processor performs a VM-EXIT: it saves guest state, loads host state, and resumes the host at a defined entry point. The exit reason is recorded for the host to inspect — for example `EXIT_REASON_CPUID` (10), `EXIT_REASON_HLT` (12), `EXIT_REASON_VMCALL` (18), `EXIT_REASON_IO_INSTRUCTION` (30), and `EXIT_REASON_EPT_VIOLATION` (48) at `arch/x86/include/uapi/asm/vmx.h:42,43,48,60,75`, or `SVM_EXIT_HLT` (`0x078`), `SVM_EXIT_IOIO` (`0x07b`), and `SVM_EXIT_NPF` (`0x400`) at `arch/x86/include/uapi/asm/svm.h:57,60,100`. A VM-ENTRY is the opposite transition: the host loads guest state into the hardware control block and starts executing guest code again. `vmcs_writel(HOST_RIP, (unsigned long)vmx_vmexit)` at `arch/x86/kvm/vmx/vmx.c:4505` illustrates the handoff, setting the exact host instruction pointer reached on VM-EXIT that §29.5.2 traces through `vmenter.S`.

**The hardware save-and-control block.** VMX uses a VMCS (Virtual Machine Control Structure) to hold guest state, host state, execution controls, and exit information; SVM uses a VMCB, declared as `struct vmcb` at `arch/x86/include/asm/svm.h:544`, whose `vmcb_control_area` holds intercept and exit information and whose `vmcb_save_area` holds guest register and system state. This block is the contract between software and the processor for each world switch: the host prepares guest state and control bits before VM-ENTRY, and hardware writes the exit reason and updated guest state back on VM-EXIT. On the software side, `vcpu->mode` with `OUTSIDE_GUEST_MODE` and `IN_GUEST_MODE` at `include/linux/kvm_host.h:282-284` records which world a vCPU thread currently occupies, which is what lets cross-thread vCPU requests decide whether a kick IPI is needed (§29.4.4). Section 29.5.1 turns to the specific architecture state that moves between `struct kvm_vcpu_arch` and these hardware blocks.

**Why guest address translation needs a second dimension.** Giving the guest control of CR3 creates a hazard: guest page tables could map any host physical address. Hardware virtualization therefore offers a second translation layer beneath the guest's own page tables. On VMX, EPT is enabled through `SECONDARY_EXEC_ENABLE_EPT` and its root is installed with `EPT_POINTER` at `arch/x86/kvm/vmx/vmx.c:3558`; on SVM, nested paging is enabled by `npt_enabled` (`arch/x86/kvm/svm/svm.c:139`, exposed through `module_param_named(npt, ...)` at `:140`) and installs the nested page-table root in `struct vmcb_control_area.nested_cr3` (`arch/x86/include/asm/svm.h:124` and `:150`); `svm_load_mmu_pgd()` at `arch/x86/kvm/svm/svm.c:4808` writes `svm->vmcb->control.nested_cr3 = __sme_set(root_hpa)` at `:4815` and marks `VMCB_NPT` dirty at `:4816`. A guest virtual address is first translated by guest page tables into a guest physical address, and then by the host-controlled second-level table into a host physical address; an attempt to step outside the memory assigned to the VM produces an EPT violation or nested-page fault instead of reaching unrelated host memory. Section 29.6.2 owns the software MMU roles and fault handling built on this hardware capability.

**What this isolation buys over same-kernel isolation.** The namespace and cgroup primitives owned by [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md) confine processes that still share one kernel: a flaw in that kernel or in a loaded driver is visible to every tenant. Virtualization moves the trust boundary by giving each guest its own kernel running at ring 0 inside non-root mode, with its own address space and virtual devices, while the host kernel and hypervisor remain in root mode and control the VMCS/VMCB and second-level translation. The price is a transition cost on every intercepted event and a duplicated kernel image per guest, which is why KVM's control bits are chosen to keep ordinary guest execution — including most guest kernel instructions and memory accesses within assigned pages — entirely inside non-root mode, and why virtio (§29.7) reduces the remaining I/O exits to rings in guest memory. Together with the ring model of [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md) §2.1, this root versus non-root distinction is the hardware basis for everything that follows in this section.

### 29.5.1 What a world switch saves

A world switch is the transition from host context to guest context and back. The hardware defines the save area: VMX uses a VMCS whose host and guest fields are separate, while SVM uses a VMCB whose save area holds guest state and whose control area holds intercept and exit information. The kernel's job is to make the hardware state meet the guest at the moment of entry and to reconstruct its own state at the moment of exit.

The state to be saved is architecture state owned by [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md): general registers, instruction pointer, stack pointer, flags, control registers, debug registers, segment state, MSRs, FPU and vector state. The world-switch code does not reinterpret this state; it moves it between `struct kvm_vcpu_arch` and the hardware save area. The important design choice is that the assembly routines are the only places that touch the physical registers, because they can run with interrupts disabled and with precise unwind annotations.

### 29.5.2 The VMX path

`vmx_vcpu_run()` at `arch/x86/kvm/vmx/vmx.c:7359` is the C-side entry. It derives `struct vcpu_vmx` with `to_vmx()` and checks `vt.emulation_required`; if guest state is invalid it synthesizes an invalid-state VM-exit and returns `EXIT_FASTPATH_NONE` without ever executing a launch instruction. It emits the `kvm_entry` trace event, refreshes the PLE window when dirty, and writes guest RSP and RIP into the VMCS from the register cache when those registers are dirty. It refreshes `HOST_CR3` and `HOST_CR4` immediately before entry, with a comment at `arch/x86/kvm/vmx/vmx.c:7412-7423` explaining that a temporary mm used for kernel text patching can change the current ASID at any time.

The function then loads guest XSAVE state, handles processor trace and performance-monitor MSRs, configures the preemption timer when immediate exit is requested, waits for the LAPIC timer to expire with `kvm_wait_lapic_expire()`, and calls `vmx_vcpu_enter_exit()`. `vmx_vcpu_enter_exit()` at `arch/x86/kvm/vmx/vmx.c:7319` is a `noinstr` function: it calls `guest_state_enter_irqoff()`, applies the L1D flush or CPU-buffer clear when the corresponding static branch is active, writes CR2 when the cached value differs, and calls `__vmx_vcpu_run()` at `arch/x86/kvm/vmx/vmx.c:7333`. On return it reads CR2 back, clears the lazy-load register bits, reads the exit reason from the VMCS, and calls `vt_handle_nmi()` at `arch/x86/kvm/vmx/vmx.c:7351` (which replaced vmx_handle_nmi() after the VT-core refactor) before `guest_state_exit_irqoff()`.

`__vmx_vcpu_run()` is defined in assembly at `arch/x86/kvm/vmx/vmenter.S:23`. Its comment at lines 13-22 states the 7.4 contract: the arguments are the `struct vcpu_vmx` pointer and a flags word selecting `KVM_ENTER_VMRESUME` versus `vmlaunch`, saving `SPEC_CTRL`, and CPU-buffer clearing for MMIO; it returns zero on VM-exit and one on VM-fail. The guest register array now lives inside `struct vcpu_vmx`, so only two arguments are passed. The routine pushes callee-saved registers and both arguments on the stack, handles `MSR_IA32_SPEC_CTRL` when the guest value differs, and loads the guest general registers including R8 through R15 on x86_64. A bit test on the flags word selects `vmresume` at line 106 or `vmlaunch` at line 110; both instructions are covered by exception fixups to `.Lfixup` at line 213.

The comment at `arch/x86/kvm/vmx/vmenter.S:93-99` is the key to reading the assembly: after a successful launch or resume, control flow resumes at the `vmx_vmexit` label (line 116) because the VMCS host RIP points there. This is not a normal function return, and the `UNWIND_HINT_SAVE` (line 99) and `UNWIND_HINT_RESTORE` (line 119) pair tells objtool how to unwind across the discontinuity. At `vmx_vmexit` the routine saves guest RAX on the stack, reloads the `vmx` pointer from its stack slot, stores every guest register back into the register array in `struct vcpu_vmx`, and eventually returns zero. The `.Lvmfail` path at line 217 sets the return value to one.

### 29.5.3 The SVM path

`svm_vcpu_run()` at `arch/x86/kvm/svm/svm.c:4626` is the C-side SVM entry. It writes guest RAX, RSP, and RIP into the VMCB save area, disables single-stepping when an event is being injected, sends a reschedule IPI when immediate exit is requested, and calls `pre_svm_run()` to set up nested state. A failure there produces `KVM_EXIT_FAIL_ENTRY` with the SVM error code. It synchronizes the LAPIC TPR, updates the ASID when it differs from the VMCB value, writes CR2, and sets DR6 to a value that makes debug exceptions attributable.

The routine then clears interrupts with `clgi()`, loads guest XSAVE state, optionally updates `DEBUGCTL` when hardware does not switch it, and waits for the LAPIC timer. It restores the guest speculative-control value when the processor does not provide virtual specialization, calls `svm_vcpu_enter_exit()`, and restores the host value afterward. On return it copies CR2, RAX, RSP, and RIP from the VMCB back into `struct kvm_vcpu_arch` unless the guest is an encrypted state guest, where the hardware save area is not readable in the same way.

`svm_vcpu_enter_exit()` at `arch/x86/kvm/svm/svm.c:4594` is again `noinstr`. It calls `guest_state_enter_irqoff()`, enables local interrupts with `raw_local_irq_enable()` at line 4611 — safe because the global interrupt flag is clear for the entire path, as the comment at lines 4601-4610 explains — clears the AMD divider state, and calls either `__svm_sev_es_vcpu_run()` for an encrypted-state guest or `__svm_vcpu_run()` at `arch/x86/kvm/svm/svm.c:4619`. It disables local interrupts again and calls `guest_state_exit_irqoff()`.

`__svm_vcpu_run()` is defined at `arch/x86/kvm/svm/vmenter.S:37`. It saves callee-saved registers and the arguments on the stack, restores the guest speculative-control MSR, uses `vmcb01` for VMLOAD and VMSAVE so that guest state need not be copied between control blocks for nested guests, executes `vmrun`, and reconstructs host state on the `vmexit` label. The structural similarity to the VMX assembly is deliberate: both routines are leaf-level world switches with precise unwind hints and no C calls between register save and hardware entry.

### 29.5.4 World-switch diagram

```mermaid
flowchart TB
    subgraph USER["User space"]
        U["KVM_RUN ioctl on vCPU fd"]
    end
    subgraph GENERIC["Generic x86 execution"]
        IO["kvm_vcpu_ioctl"]
        RUN["kvm_arch_vcpu_ioctl_run"]
        OUTER["vcpu_run outer loop"]
        ENTER["vcpu_enter_guest"]
        REQ["service vCPU requests<br/>TLB flush, clock, MMU sync"]
        INNER["inner re-entry loop"]
        HEXIT["kvm_x86_call handle_exit<br/>fastpath_t"]
    end
    subgraph VMX["VMX vendor path — CONFIG_KVM_INTEL not set"]
        VR["vmx_vcpu_run"]
        VE["vmx_vcpu_enter_exit"]
        VA["__vmx_vcpu_run assembly"]
        VL["vmlaunch or vmresume"]
        VMXE["VM exit resumes at vmx_vmexit, the HOST_RIP target"]
        VMEX["vmx_vmexit: save guest regs, return exit status"]
    end
    subgraph SVM["SVM vendor path — CONFIG_KVM_AMD not set"]
        SR["svm_vcpu_run"]
        SE["svm_vcpu_enter_exit"]
        SA["__svm_vcpu_run assembly"]
        SL["vmrun"]
        SVMEX["vmexit label: VMCB save area"]
    end
    G["Guest execution in long mode"]
    U --> IO
    IO --> RUN
    RUN --> OUTER
    OUTER --> ENTER
    ENTER --> REQ
    REQ --> INNER
    INNER -->|"kvm_x86_call vcpu_run — static call"| VR
    INNER -->|"kvm_x86_call vcpu_run — static call"| SR
    VR --> VE
    VE --> VA
    VA --> VL
    VL --> G
    G --> VMXE
    VMXE --> VMEX
    VMEX -->|"exit reason then handle_exit"| HEXIT
    SR --> SE
    SE --> SA
    SA --> SL
    SL --> G
    G --> SVMEX
    SVMEX -->|"exit code then handle_exit"| HEXIT
    HEXIT -->|"kernel handled: re-enter"| INNER
    HEXIT -->|"device model needed: KVM_RUN returns"| OUTER
    OUTER -->|"exit_reason in shared page"| U
```

The diagram shows one dispatch point and two vendor branches. Both solid vendor paths are source-tree capability only: `CONFIG_KVM_INTEL` is not set and `CONFIG_KVM_AMD` is not set in the reference build. The generic loop and the static-call mechanism are likewise compiled only when `CONFIG_KVM` is enabled; the figure describes the 7.4 implementation, not the reference build. Every edge follows a call or a hardware transition named above.

### 29.5.5 Exit classification

The two world-switch routines share a set of invariants that are worth stating explicitly. Both are marked `noinstr` so that the tracing instrumentation cannot be inserted into the window between saving host state and entering guest state. Both disable interrupts with the guest-state helpers `guest_state_enter_irqoff()` and `guest_state_exit_irqoff()`, which also tell lockdep that the interrupt state is changing. Both keep the assembly portion leaf-like: the stack is saved explicitly, arguments are pinned on the stack before registers are overwritten, and no C function is called between the last host register save and the hardware entry instruction. The unwind hints in the two assembly files exist because the hardware entry does not return in the ordinary sense; control resumes at a labeled host address chosen by the VMCS or VMCB.

The register cache is the other shared invariant. `struct kvm_vcpu_arch` has `regs_avail` and `regs_dirty` bitmaps, and the world switch consults them rather than reading or writing every register on every entry. VMX writes only dirty RSP and RIP into the VMCS before entry and clears `regs_dirty` afterward, while SVM writes RAX, RSP, and RIP into the VMCB and reads them back on exit. The lazy-load register set is cleared after `__vmx_vcpu_run()` returns, so the next accessor knows that reloading from hardware is required. This is why the accessor functions mandated by the comment at `arch/x86/include/asm/kvm_host.h:716-721` are not merely a style rule: they are the only correct way to observe a register whose cached value may be stale.

After the vendor routine returns, `kvm_x86_call(handle_exit)` classifies the exit. Some exits are consumed entirely in the kernel: a TLB flush request, a timer expiration, a posted-interrupt synchronization, or a nested virtualization transition that the vendor code handles and converts into `EXIT_FASTPATH_REENTER_GUEST`. Those never appear in `struct kvm_run`.

Other exits require user space because only the device model knows what the guest's port or MMIO access means. The vendor code writes `exit_reason` and the associated union member into the shared page, returns `EXIT_FASTPATH_EXIT_USERSPACE`, and `vcpu_run()` breaks the outer loop. User space emulates the instruction, writes any result back into `struct kvm_run`, and issues another `KVM_RUN`. The `complete_userspace_io` callback described in section 29.4.2 is how the kernel resumes the instruction stream after that emulation. Halt and interrupt-window exits are a third class: they suspend the vCPU until an event arrives rather than requesting a device model.

## 29.6 Guest memory and the MMU

### 29.6.1 Installing a memory region

User space describes guest memory with `struct kvm_userspace_memory_region` and a `KVM_SET_USER_MEMORY_REGION` ioctl. `kvm_vm_ioctl_set_memory_region()` at `virt/kvm/kvm_main.c:2202` forwards to `kvm_set_memory_region()` at `virt/kvm/kvm_main.c:2047`, which runs under `kvm->slots_lock`. The function validates the flags with `check_memory_region_flags()`, derives the address space from the high bits of `slot` and the slot id from the low bits with a `u16` cast, and checks that the guest physical address, the user-space address, and the size are all page-aligned and non-overflowing. `access_ok()` verifies that the user range is legal, and `KVM_MEM_GUEST_MEMFD` requires an aligned offset and a non-wrapping range. The slot id and address space are bounded by `kvm_arch_nr_memslot_as_ids()` and `KVM_MEM_SLOTS_NUM`.

Once validated, the code looks up the old slot with `id_to_memslot()`, computes the change type, and builds a new slot in the inactive `struct kvm_memslots` set. `kvm_set_memslot()` fills the `base_gfn`, `npages`, `userspace_addr`, `flags`, and `dirty_bitmap` fields, updates the three indexes, and increments the generation. The RCU pointer is then flipped so that new vCPU entries see the new layout while existing entries finish on the old one under SRCU. This is the concrete reason `vcpu_run()` holds the vCPU SRCU read lock across the whole run.

For private guest memory, 7.4 also supports changing a `guest_memfd` range between private and shared attributes in place rather than copying the backing pages into a separate file. `__kvm_gmem_set_attributes()` at `virt/kvm/guest_memfd.c:685` tracks per-range `KVM_MEMORY_ATTRIBUTE_PRIVATE` state in a maple tree (`gi->attributes` at line 698) under `filemap_invalidate_lock()`. When switching to private it unmaps userspace mappings and checks for outstanding references (lines 712-728); when switching to shared it invalidates private mappings and, on architectures with `CONFIG_HAVE_KVM_ARCH_GMEM_CONVERT`, calls `kvm_gmem_make_shared()` at `virt/kvm/guest_memfd.c:649`, which walks the folios in the range and calls `kvm_arch_gmem_make_shared()` at line 674 to convert the PFNs in place. The private-direction counterpart is `kvm_arch_gmem_make_private()`, called from `virt/kvm/guest_memfd.c:1202` when faulting in private guest memory. This is the mechanism behind in-place private/shared switching for confidential guests; it lives in the generic guest-memfd code rather than in host x86 KVM's dirty-logging path.

### 29.6.2 Address translation and page faults

`struct kvm_mmu` is the translation engine, and its mode is determined by the walk's `cpu_role` and the MMU's `root_role`. The two-level translation used for a guest translates guest virtual addresses to guest physical addresses using the guest's own page tables, then guest physical addresses to host physical addresses using the kernel's mapping. The second level is what the memory slots supply: a guest frame number is mapped to a user-space virtual address, which is then resolved through the host page tables. The `page_fault` and `sync_spte` pointers at the head of `struct kvm_mmu`, and the `w` pagewalk table they use, are the dispatch points that change when the root role changes.

A guest page fault reaches `kvm_mmu_page_fault()` at `arch/x86/kvm/mmu/mmu.c:6687`. The function checks that the current root is valid, then looks at the error code. A reserved-bit fault with `PFERR_RSVD_MASK` set is the signal for emulated MMIO, and `handle_mmio_page_fault()` decides whether it can be satisfied by the MMIO emulation path or must be converted into an emulation request. Otherwise `kvm_mmu_do_page_fault()` walks the appropriate fault handler for the current MMU role, which may install a shadow page-table entry or fault in a two-dimensional mapping entry. The result codes include retry, emulate, and done; a fault that cannot be resolved becomes an exit to user space or an emulation of the faulting instruction.

The MMU notifier in `struct kvm` is the link to host memory management. When the host unmaps or migrates a page backing a slot, the notifier increments `mmu_invalidate_seq` under `mn_invalidate_lock` and marks the affected guest mappings invalid. The next vCPU entry observes the sequence change through a vCPU request and flushes the relevant roots. `KVM_REQ_MMU_SYNC` and `KVM_REQ_LOAD_MMU_PGD`, both serviced in `vcpu_enter_guest()`, are the vCPU-side half of that protocol. Dirty tracking is the other half of the memory story: `kvm_slot_dirty_track_enabled()` tests `KVM_MEM_LOG_DIRTY_PAGES`, and `kvm_dirty_bitmap_bytes()` computes the bitmap size from `npages`. Userspace can read and clear the bitmap to implement live migration.

### 29.6.3 Interaction with IOMMU and DMA

Guest memory is backed by ordinary user pages, and the host hardware that accesses it on behalf of assigned devices is controlled by the IOMMU. [Chapter 25, IOMMU and DMA](25-iommu-and-dma.md) owns the domain and mapping machinery; this chapter states only the boundary. The host KVM (`CONFIG_KVM` not set) subsystem publishes pinned pages to the VFIO path, which programs the IOMMU so that an assigned device can DMA into guest memory. The guest-side virtio driver, by contrast, uses the DMA API to obtain bus addresses for its ring and buffers. Whether that mapping is identity or translated depends on the guest's own IOMMU configuration, which is again chapter 25's subject.

The distinction matters for reading the virtio ring code. When a virtio device is behind an IOMMU in the guest, the addresses written into descriptors must be DMA addresses, not kernel virtual addresses. The ring implementation records whether it uses the mapping API in `vring_virtqueue.use_map_api` and stores the resulting DMA address alongside each descriptor. The host side of the same device does its own translation, so a single buffer is translated twice in the two different address spaces. Neither translation is re-derived here.

### 29.6.4 Dirty tracking and the dirty ring

Dirty tracking answers a different question from translation: which guest pages were written since the last time user space checked? The bitmap in `struct kvm_memory_slot` is the original mechanism. `kvm_slot_dirty_track_enabled()` tests `KVM_MEM_LOG_DIRTY_PAGES`, `kvm_dirty_bitmap_bytes()` derives the bitmap length from `npages`, and `kvm_second_dirty_bitmap()` returns the second bitmap used for the atomic clear-and-collect handoff. A monitor reads and clears the bitmap after stopping or synchronizing the vCPUs, then transfers only the changed pages. The cost is a write-protect fault on the first write to each page, which is serviced by the MMU fault path described in section 29.6.2.

The dirty ring is the newer alternative and is represented by `struct kvm_dirty_ring` in each `struct kvm_vcpu`. Instead of a shared bitmap with a global protect-and-scan cycle, each vCPU appends the guest frame number of a dirtied page to its own ring and raises a signal when the ring fills. `kvm_vm_ioctl_create_vcpu()` allocates the ring when `kvm->dirty_ring_size` is nonzero, and `kvm_dirty_ring_check_request()` in `vcpu_enter_guest()` converts a full ring into an exit to user space. The benefit is that the kernel no longer needs to write-protect pages on every collection cycle; the vCPU records the dirtied gfn directly at the fault site.

The two mechanisms are configured per VM and are mutually exclusive in practice. `manual_dirty_log_protect` in `struct kvm` selects the mode in which user space performs its own protection protocol, and `dirty_ring_with_bitmap` records whether a bitmap is still maintained alongside a ring. Both feed the same consumer: a live-migration loop that iteratively copies changed pages until the remaining dirty set is small enough to pause the guest. This chapter owns the kernel-side data structures and the point at which a vCPU reports a dirty page; it does not describe the migration protocol in user space.

**Since 7.4:** On AMD, KVM supports Page Modification Logging (PML), which reduces the write-protect VM-exit cost of dirty tracking by letting hardware record the guest frame numbers of written pages in a dedicated per-vCPU log page. The `pml` module parameter at `arch/x86/kvm/svm/svm.c:182-183` defaults to true; `init_vmcb()` at `arch/x86/kvm/svm/svm.c:1138` installs its physical address in `control->pml_addr` at line 1288, and `svm_update_cpu_dirty_logging()` at line 3413 toggles `SVM_MISC_ENABLE_PML` in the VMCB control area when dirty logging is enabled for a memslot. Hardware support is gated at `arch/x86/kvm/svm/svm.c:5873` on `npt_enabled && cpu_feature_enabled(X86_FEATURE_PML)`, so this acceleration applies only to nested-paging AMD hosts that implement PML.

## 29.7 Guest-side virtio

### 29.7.1 Why virtio exists

An emulated device presents a hardware interface that the guest must drive exactly as if it were physical: programmed registers, descriptor tables in a format the device chose, and interrupts for every completion. That is accurate but slow because each access can trap. Virtio replaces the emulated hardware interface with a paravirtual one: the guest and the device model agree on a simple ring format, the guest writes buffers into the ring, and a single register write notifies the host. The transport can be PCI, and the reference build uses the PCI transport.

`CONFIG_VIRTIO_PCI=y` at `arch/x86/configs/x86_64_defconfig:227` selects `VIRTIO_PCI_LIB` and `VIRTIO` at `drivers/virtio/Kconfig:50-54`. `CONFIG_VIRTIO` itself is a hidden selected tristate declared at `drivers/virtio/Kconfig:5-12`, so it has no literal defconfig line but is compiled because the PCI driver selects it. `CONFIG_VIRTIO_PCI_LEGACY` is enabled by `default y` at `drivers/virtio/Kconfig:68-72` (block ending at line 87), depends on `VIRTIO_PCI`, and selects `VIRTIO_PCI_LIB_LEGACY`; the legacy transition path is therefore available in the reference build. `CONFIG_HYPERVISOR_GUEST=y` and `CONFIG_PARAVIRT=y` at defconfig lines 32 and 33 are the guest-side paravirtualization context and are not related to the host KVM (`CONFIG_KVM` not set) path.

### 29.7.2 The generic virtio objects

`struct virtio_device` at `include/linux/virtio.h:172` is the generic device. It embeds `struct device dev` so that [Chapter 23, Device model and drivers](23-device-model-and-drivers.md) owns its lifetime and binding. `id` identifies the device type and vendor, `config` points at the `struct virtio_config_ops` table supplied by the transport, `vqs` is the list of queues, and `features` holds the negotiated feature bits. `priv` is transport-private data, and `vmap` carries the DMA mapping context. `register_virtio_device()` is the call that publishes the device to the virtio bus, and `unregister_virtio_device()` removes it.

`struct virtqueue` at `include/linux/virtio.h:32` is the generic queue handle. It contains a `list` node for the device's queue list, a `callback` invoked on completion, a `name`, a back pointer `vdev`, an `index` used in the notification write, `num_free` and `num_max` counters, a `reset` flag, and an opaque `priv` pointer used by the notification function. The API that operates on it is split between the core in `drivers/virtio/virtio_ring.c` and the transport: `virtqueue_add_outbuf()` and `virtqueue_add_inbuf()` place descriptors, `virtqueue_kick()` publishes them, and `virtqueue_get_buf_ctx()` reclaims completed buffers.

`struct virtio_pci_device` at `drivers/virtio/virtio_pci_common.h:63` is the PCI transport instance. It embeds `struct virtio_device vdev` first, then `struct pci_dev *pci_dev`, and a union of `struct virtio_pci_legacy_device ldev` and `struct virtio_pci_modern_device mdev`. `is_legacy` records which member is valid. `virtqueues` and `slow_virtqueues` are the interrupt dispatch lists, `vqs` is an array indexed by queue number, and `msix_vectors`, `msix_used_vectors`, and `per_vq_vectors` describe interrupt allocation. The function pointers `setup_vq`, `del_vq`, `config_vector`, and `avq_index` are assigned by the modern or legacy probe routine; the common code calls them without knowing which transport is active.

The ring implementation adds `struct vring_virtqueue` at `drivers/virtio/virtio_ring.c:193`, which embeds `struct virtqueue vq` and records `packed_ring`, `use_map_api`, `weak_barriers`, `indirect`, `event`, `free_head`, `num_added`, and `last_used_idx`. A union holds either `struct vring_virtqueue_split` or `struct vring_virtqueue_packed`, and `notify` is the function pointer assigned by the transport. This structure is where the ring layout and the DMA mapping live; the generic `struct virtqueue` is only the public handle.

The two layouts differ in how producer and consumer positions are published. The split ring keeps a descriptor table, an available ring written by the driver, and a used ring written by the device as three separate areas. The packed ring interleaves descriptors and used flags in a single array with wrap counters, which reduces cache-line traffic but requires a different barrier discipline. `weak_barriers` records whether the transport guarantees ordering strongly enough to skip heavier barriers. `indirect` records whether the device accepts a descriptor that points at a table of further descriptors, letting one ring entry describe a long scatter-gather list.

Feature negotiation decides which of those facilities are available. `struct virtio_device` stores the offered and accepted feature bits in its `features` field, and the class driver selects a subset before setting the driver-ready status. The transport's `config` operations provide the read and write accessors for feature words and for device-specific configuration space. When the device changes a configuration field it raises a configuration-change interrupt; `virtio_config_changed()` forwards that to the driver's change callback. The negotiation is therefore the contract that makes the ring format predictable: the driver never assumes a feature the device did not offer, and the device never relies on a feature the driver did not accept.

Buffers are described by scatter-gather arrays and passed to `virtqueue_add_outbuf()` for device-readable data or `virtqueue_add_inbuf()` for device-writable data. Both funnel into `virtqueue_add()`, which walks the array, allocates descriptor slots from `free_head`, and writes the addresses and lengths into the ring. `num_free` is decremented for each slot consumed. The caller receives an opaque token that is returned by `virtqueue_get_buf_ctx()` when the device has used the buffer; `len` reports how many bytes the device actually wrote. The token is ordinary driver data, not a kernel pointer, which lets a driver keep its own request object alongside each descriptor chain.

### 29.7.3 PCI probe and transport selection

`virtio_pci_probe()` at `drivers/virtio/virtio_pci_common.c:689` is the PCI driver's probe callback. It allocates `struct virtio_pci_device`, sets `pci_set_drvdata()`, wires `vdev.dev.parent` to the PCI device, and initializes `virtqueues`, `slow_virtqueues`, and `lock`. It calls `pci_enable_device()` and then chooses a transport.

When `force_legacy` is set it calls `virtio_pci_legacy_probe()` first and falls back to `virtio_pci_modern_probe()` if the legacy mapping fails with `-ENODEV` or `-ENOMEM`. Otherwise it calls `virtio_pci_modern_probe()` first and falls back to `virtio_pci_legacy_probe()` on `-ENODEV`. The modern wrapper at `drivers/virtio/virtio_pci_modern.c:1269` calls `vp_modern_probe()` at line 1277, then assigns `vdev.config`, `config_vector`, `setup_vq`, `del_vq`, `avq_index`, and `isr`. The legacy wrapper at `drivers/virtio/virtio_pci_legacy.c:204` calls `vp_legacy_probe()` at line 212 and assigns the same set of pointers with `is_legacy = true`.

`vp_modern_probe()` at `drivers/virtio/virtio_pci_modern_dev.c:223` discovers the PCI capabilities that define the modern interface: common configuration, ISR, notification area, and device-specific configuration. `vp_legacy_probe()` at `drivers/virtio/virtio_pci_legacy_dev.c:16` maps the legacy I/O BAR and reads the device id from the legacy register layout. Both fill `struct virtio_pci_device` so that the common code can proceed identically. After the transport probe, `virtio_pci_probe()` calls `pci_set_master()` and `register_virtio_device()`, which hands the device to the virtio bus and eventually to a class driver.

### 29.7.4 Queue discovery and notification

`vp_find_vqs()` at `drivers/virtio/virtio_pci_common.c:525` discovers and sets up all queues. It tries three MSI-X policies in order — one vector per queue, a shared vector for configuration and slow-path queues, and a single shared vector for all queues — by calling `vp_find_vqs_msix()`. If MSI-X is unavailable and the device has a legacy interrupt line, it falls back to `vp_find_vqs_intx()`. The policy order is an optimization: per-queue vectors give the best scaling, but the fallback keeps a device usable when interrupt vectors are scarce.

`vp_setup_vq()` at `drivers/virtio/virtio_pci_common.c:205` allocates a `struct virtio_pci_vq_info`, calls the transport's `setup_vq` function pointer, and links the resulting queue into `virtqueues` or `slow_virtqueues` depending on whether the callback is present and the vector is a slow-path vector. The spinlock `vp_dev->lock` protects those lists because an interrupt can arrive while another queue is being set up. The split between the generic `struct virtqueue` and the transport info object lets the common code handle interrupt dispatch without touching transport registers.

Interrupt vector allocation is recorded in `struct virtio_pci_device`. `msix_vectors` is the number of vectors the PCI function supports, `msix_used_vectors` counts the ones claimed, and `msix_affinity_masks` holds the CPU masks used to steer per-queue interrupts. `per_vq_vectors` records whether the per-queue policy succeeded. The constants `VP_MSIX_CONFIG_VECTOR` and `VP_MSIX_VQ_VECTOR` at `drivers/virtio/virtio_pci_common.h:120-122` reserve the first vector for configuration changes and the second onward for queues, which is why at least two vectors are needed for MSI-X. `vp_config_changed()` handles the configuration vector and calls `virtio_config_changed()` on the generic device; `vp_vring_slow_path_interrupt()` dispatches a shared vector to every queue on the slow list. When MSI-X cannot be used at all, `vp_find_vqs_intx()` requests a single legacy interrupt line and dispatches from it.

`vp_notify()` at `drivers/virtio/virtio_pci_common.c:51` is the notification primitive. It writes the queue index to the notification register with `iowrite16(vq->index, (void __iomem *)vq->priv)` and returns true. `virtqueue_kick()` in `drivers/virtio/virtio_ring.c:3244` calls `virtqueue_kick_prepare()` to decide whether an update is actually needed — the event-index feature lets the device suppress unnecessary notifications — and only then calls `virtqueue_notify()`, which reaches `vp_notify()`. The combination keeps the common case to a single register write.

On the completion side `vring_interrupt()` at `drivers/virtio/virtio_ring.c:3448` checks `more_used()` to avoid a spurious callback, optionally records an event trigger hint, and calls `vq->callback` when one is registered. The interrupt descriptor is owned by [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md); this chapter owns only the fact that the handler consults the ring before invoking the driver callback.

### 29.7.5 Virtio device and queue diagram

```mermaid
flowchart TB
    subgraph PCI["PCI transport — CONFIG_VIRTIO_PCI=y"]
        PROBE["virtio_pci_probe"]
        MOD["virtio_pci_modern_probe → vp_modern_probe"]
        LEG["virtio_pci_legacy_probe → vp_legacy_probe"]
        COMMON["virtio_pci_common<br/>struct virtio_pci_device"]
        VQS["vp_find_vqs → vp_setup_vq"]
        NOTIFY["vp_notify: iowrite16 queue index"]
        IRQ["vring_interrupt on MSI-X or INTx"]
    end
    subgraph CORE["Virtio core"]
        REG["register_virtio_device"]
        DEV["struct virtio_device<br/>features, config ops, vqs"]
        VQ["struct virtqueue<br/>index, callback, num_free"]
        VRING["struct vring_virtqueue<br/>split or packed ring, DMA map"]
    end
    subgraph DRV["Guest class drivers — all =y"]
        BLK["virtio_blk: block requests"]
        NET["virtio_net: packets"]
        CON["virtio_console: consoles and ports"]
        IN["virtio_input: keyboards and pointers"]
    end
    RING["Shared ring in guest memory<br/>descriptor, available, used"]
    HOST["Host device model"]
    PROBE --> MOD
    PROBE --> LEG
    MOD --> COMMON
    LEG --> COMMON
    COMMON --> REG
    REG --> DEV
    BLK -->|"config.find_vqs on vdev"| VQS
    NET -->|"config.find_vqs on vdev"| VQS
    CON -->|"config.find_vqs on vdev"| VQS
    IN -->|"config.find_vqs on vdev"| VQS
    VQS -->|"vp_setup_vq returns queue"| VQ
    VQ -->|"embedded in"| VRING
    VRING --> RING
    RING -->|"virtqueue_kick → virtqueue_notify"| NOTIFY
    NOTIFY -->|"notification register write"| HOST
    HOST -->|"device writes used descriptors and raises interrupt"| RING
    RING --> IRQ
    IRQ -->|"callback after more_used"| DRV
```

Every solid edge above is a call or a data-path transition present in the reference build. The host device model node is outside the kernel tree described here; the arrow into it is the notification register write and the arrow back is the interrupt that reaches `vring_interrupt()`. The class drivers are active because `CONFIG_VIRTIO_BLK=y`, `CONFIG_VIRTIO_NET=y`, `CONFIG_VIRTIO_CONSOLE=y`, and `CONFIG_VIRTIO_INPUT=y` are literal defconfig lines.

### 29.7.6 Active guest device classes

The block driver at `drivers/block/virtio_blk.c` uses one or more virtqueues to submit requests and receives completions through the callback. It is the storage path for a guest whose root filesystem is a virtio block device, and `CONFIG_VIRTIO_BLK=y` at `arch/x86/configs/x86_64_defconfig:134` makes it built in. The network driver at `drivers/net/virtio_net.c` uses receive and transmit queues and negotiates features such as padding and checksum offload; `CONFIG_VIRTIO_NET=y` at line 156 makes it built in. The console driver at `drivers/char/virtio_console.c` provides consoles and generic ports, with `CONFIG_VIRTIO_CONSOLE=y` at line 181. The input driver at `drivers/virtio/virtio_input.c` supports keyboards, mice, and tablets, with `CONFIG_VIRTIO_INPUT=y` at line 228.

All four drivers depend on the same chain: `CONFIG_VIRTIO_PCI=y` selects `CONFIG_VIRTIO`, the PCI transport registers a `struct virtio_device`, and the bus match logic owned by chapter 23 binds the class driver to the device id. No host KVM (`CONFIG_KVM` not set) capability is needed for any of them to work in the reference build; they only need a virtual machine monitor that presents virtio PCI functions. This is the concrete sense in which guest-side virtio is active while the host path is not.

## 29.8 Interactions with other subsystems

### 29.8.1 Hardware foundations

[Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md) owns the register and paging model that the world switch manipulates. The assembly routines in `arch/x86/kvm/vmx/vmenter.S` and `arch/x86/kvm/svm/vmenter.S` load and save general registers, instruction pointers, stack pointers, and flags; `struct kvm_vcpu_arch` holds the control registers, MSRs, and FPU state between entries. This chapter names those fields and the point at which they move, and leaves the description of the formats themselves to chapter 2.

### 29.8.2 Interrupts and exceptions

[Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md) owns interrupt delivery. Three interrupt-related mechanisms appear here without being re-derived: the VM-exit that transfers control from guest to host, the `vring_interrupt()` handler that completes a virtqueue, and the reschedule IPI used to force an immediate exit. The local APIC is virtualized in `struct kvm_vcpu_arch` with an in-kernel `struct kvm_lapic`, and timer injection is driven from the vCPU loop. The exception path that turns a reserved-bit page fault into emulated MMIO is named here but its vectoring belongs to chapter 10.

### 29.8.3 Device model and drivers

[Chapter 23, Device model and drivers](23-device-model-and-drivers.md) owns binding and lifetime. `struct virtio_device` embeds `struct device`, `register_virtio_device()` publishes it, and the class drivers are matched by device id. `struct virtio_pci_device` embeds a `struct pci_dev` pointer and uses `pci_set_drvdata()`. This chapter starts after `virtio_pci_probe()` has been called and does not explain how the PCI core found the function or how the driver match was decided.

### 29.8.4 IOMMU and DMA

[Chapter 25, IOMMU and DMA](25-iommu-and-dma.md) owns DMA mapping and IOMMU domains. The virtio ring uses `vring_virtqueue.use_map_api` to decide whether to map buffers, and the host side pins guest pages for assigned devices through VFIO. Both are consumers of the DMA API. The MMU notifier in `struct kvm` and the slot invalidation protocol described in section 29.6 are the interface between guest memory and host reclaim, not a re-derivation of either subsystem.

### 29.8.5 Tracing and observability

[Chapter 28, Tracing and observability](28-tracing-and-observability.md) owns the events and probes that can observe this code. The vCPU loop emits `kvm_entry` and userspace-exit events, and the vendor entry paths are valid probe targets. This chapter does not describe how a trace event is formatted or how a ring buffer is read; it only identifies the points at which an observer can attach.

### 29.8.6 Names produced for later chapters

[Chapter 30, Modules and livepatch](30-modules-and-livepatch.md) consumes the canonical names fixed here. They are `struct kvm`, `struct kvm_vcpu`, `struct kvm_vcpu_arch`, `struct kvm_memory_slot`, `struct kvm_memslots`, `struct kvm_arch`, `struct kvm_mmu`, `kvm_vcpu_ioctl()`, `kvm_arch_vcpu_ioctl_run()`, `vcpu_run()`, `vcpu_enter_guest()`, `vmx_vcpu_run()`, `__vmx_vcpu_run()`, `svm_vcpu_run()`, and `__svm_vcpu_run()`. Each is spelled exactly as it appears in the 7.4 source paths cited in this chapter, so a later discussion of module namespaces or patch targets does not need to restate the definitions.

## 29.9 Configuration labels and reference states

The table records the exact symbols and states used in this chapter. States distinguish a literal defconfig line, a Kconfig default with satisfied dependencies, and a defaultless tristate that is absent from the defconfig and has no satisfied select chain. Three categories must not be mixed: source-tree capability, build-time state, and runtime behavior.

| Symbol | State in reference x86_64 build | Evidence and consequence |
| --- | --- | --- |
| `CONFIG_VIRTUALIZATION` | enabled by `default y` | `arch/x86/kvm/Kconfig:8-10`; no literal defconfig line; option alone adds no code |
| `CONFIG_KVM` | not set | defaultless tristate at `arch/x86/kvm/Kconfig:48-64`; absent from `arch/x86/configs/x86_64_defconfig`; no enabled x86 select chain; host virtualization code not compiled |
| `CONFIG_KVM_X86` | not set | `def_tristate KVM if (KVM_INTEL != n || KVM_AMD != n)` at `arch/x86/kvm/Kconfig:20-47`; follows `CONFIG_KVM` |
| `CONFIG_KVM_INTEL` | not set | defaultless tristate at `arch/x86/kvm/Kconfig:105-115`; depends on `KVM` and `IA32_FEAT_CTL`; absent from defconfig; VMX path not compiled |
| `CONFIG_KVM_AMD` | not set | defaultless tristate at `arch/x86/kvm/Kconfig:154-163`; depends on `KVM` and `CPU_SUP_AMD` or `CPU_SUP_HYGON`; absent from defconfig; SVM path not compiled |
| `CONFIG_HYPERVISOR_GUEST` | `=y` | `arch/x86/configs/x86_64_defconfig:32`; guest-side paravirtualization context only |
| `CONFIG_PARAVIRT` | `=y` | `arch/x86/configs/x86_64_defconfig:33`; guest-side paravirtualization context only |
| `CONFIG_VIRTIO` | enabled by select | hidden tristate at `drivers/virtio/Kconfig:5-12`; selected by `VIRTIO_PCI` at `drivers/virtio/Kconfig:50-54`; no literal defconfig line |
| `CONFIG_VIRTIO_PCI` | `=y` | `arch/x86/configs/x86_64_defconfig:227`; selects `VIRTIO_PCI_LIB` and `VIRTIO` |
| `CONFIG_VIRTIO_PCI_LEGACY` | enabled by `default y` | `drivers/virtio/Kconfig:68-87`; depends on `VIRTIO_PCI`; selects `VIRTIO_PCI_LIB_LEGACY`; legacy transition available |
| `CONFIG_VIRTIO_BLK` | `=y` | `arch/x86/configs/x86_64_defconfig:134`; guest block driver built in |
| `CONFIG_VIRTIO_NET` | `=y` | `arch/x86/configs/x86_64_defconfig:156`; guest network driver built in |
| `CONFIG_VIRTIO_CONSOLE` | `=y` | `arch/x86/configs/x86_64_defconfig:181`; guest console driver built in |
| `CONFIG_VIRTIO_INPUT` | `=y` | `arch/x86/configs/x86_64_defconfig:228`; guest input driver built in |

The active set is therefore unambiguous. Guest-side virtio PCI and its four class drivers are compiled in and can bind to virtio functions presented by a virtual machine monitor. The host KVM (`CONFIG_KVM` not set) subsystem, its x86 vendor modules, and the vCPU execution paths are not compiled, so the reference build creates no system device node for hosting virtual machines and `Documentation/virt/kvm/api.rst` describes an interface that this build does not expose. `CONFIG_VIRTUALIZATION` being enabled is a menu visibility setting, not evidence that host virtualization is present.

Two traps deserve emphasis. First, the existence of `arch/x86/kvm/x86.c`, `arch/x86/kvm/vmx/vmx.c`, and `arch/x86/kvm/svm/svm.c` in the source tree proves that the capability exists in Linux 7.4, not that the reference configuration built it. Second, `CONFIG_VIRTIO` has no defconfig line but is still enabled because `CONFIG_VIRTIO_PCI=y` selects it; reading only literal defconfig lines would wrongly conclude that the virtio core is absent. The table describes what is built, not what a particular boot happens to use, and it is the authority for every configuration claim in this chapter.

## 29.10 Further reading

- `Documentation/virt/kvm/index.rst` — the index for the host virtualization documentation.
- `Documentation/virt/kvm/api.rst` — the definitive description of the file-descriptor and ioctl API, including `KVM_RUN` and the exit reasons.
- `Documentation/virt/kvm/vcpu-requests.rst` — the vCPU request API used in `vcpu_enter_guest()`.
- `Documentation/virt/kvm/halt-polling.rst` — halt-polling behavior controlled by `halt_poll_ns` and its VM-wide maximum.
- `Documentation/virt/kvm/x86/index.rst` — the x86-specific host virtualization documentation index.
- `Documentation/virt/kvm/x86/mmu.rst` — the x86 memory management unit, shadow paging, and two-dimensional translation.
- `Documentation/driver-api/virtio/index.rst` — the virtio documentation index.
- `Documentation/driver-api/virtio/virtio.rst` — the virtio transport, feature negotiation, and device lifecycle.
- `Documentation/driver-api/virtio/writing_virtio_drivers.rst` — how a class driver uses virtqueues, including buffer submission and completion callbacks.
- `arch/x86/kvm/x86.c`, `arch/x86/kvm/vmx/vmx.c`, `arch/x86/kvm/vmx/vmx.h`, `arch/x86/kvm/vmx/vmenter.S`, `arch/x86/kvm/svm/svm.c`, `arch/x86/kvm/svm/svm.h`, `arch/x86/kvm/svm/vmenter.S`, `virt/kvm/kvm_main.c`, `include/linux/kvm_host.h`, `include/uapi/linux/kvm.h`, `arch/x86/include/asm/kvm_host.h`, `arch/x86/kvm/Kconfig`, `drivers/virtio/virtio_pci_common.c`, `drivers/virtio/virtio_pci_common.h`, `drivers/virtio/virtio_pci_modern.c`, `drivers/virtio/virtio_pci_modern_dev.c`, `drivers/virtio/virtio_pci_legacy.c`, `drivers/virtio/virtio_pci_legacy_dev.c`, `drivers/virtio/virtio_ring.c`, `include/linux/virtio.h`, `drivers/virtio/Kconfig`, and `arch/x86/configs/x86_64_defconfig` — the source anchors used throughout this chapter.
