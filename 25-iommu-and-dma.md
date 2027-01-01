# Chapter 25: IOMMU and DMA

This chapter describes how Linux 7.4 on x86_64 turns a device's ordinary memory accesses into translated, policy-controlled DMA, and how IOMMU domains, groups, interrupt remapping, and userspace assignment are built around that translation path. This chapter implements its own material and consumes C4 via [Chapter 15, Process address space](15-process-address-space.md).

Validated against: Linux 7.4 (x86_64)

## 25.1 The address a device uses is not a CPU address

A driver normally thinks in virtual addresses. The kernel allocates a buffer, the driver receives a pointer, and the device is told to read or write that buffer. Hardware outside the CPU, however, does not walk the process page tables. A PCI function, a storage controller, or a network adapter places an address on the bus, and that address is interpreted according to the platform's I/O address space. On a modern x86_64 system the DMA address may be identical to a physical address, but it may also be an IOVA: an I/O virtual address translated by an IOMMU into a physical address. The DMA API exists so that a driver can obtain the address the device must use without knowing which of those cases applies.

> **Concept anchor (C4):** At the operating-system level, virtual memory gives each address space an authoritative software description of which virtual intervals are valid, and hardware translation is a lazily repaired projection of that description, so a valid address need not yet have a present hardware entry. The kernel must maintain the interval map and install translations on demand, keeping software and hardware views consistent as mappings change. Chapter 15 owns process address spaces and page tables; see [Chapter 15, Process address space](15-process-address-space.md). This chapter meets the invariant from the device side: hardware outside the CPU does not walk process page tables, so the DMA API supplies the address a device must use, which may be a physical address or an IOVA translated by an IOMMU into a physical one. A domain's page table is a second, device-facing projection of the same memory; this chapter explains how that projection is built and constrained, leaving CPU-side translation to chapter 15.

The distinction matters for correctness as well as addressing. A device may have a narrower DMA mask than the CPU's physical-address width. A buffer may cross IOMMU page boundaries. Coherent and noncoherent devices need different cache handling. A device behind an IOMMU may be restricted to the pages explicitly mapped for it, which is the basis of both isolation and controlled userspace assignment. If a driver uses a physical address directly, assumes that `virt_to_phys()` is sufficient for hardware, or keeps using a CPU pointer after ownership has been transferred to the device, it bypasses all of those rules.

This chapter owns the common translation mechanism. It explains the DMA API as the stable driver-facing interface, the IOMMU core as the owner of domains and groups, and the x86 vendor drivers as providers of page-table operations. It also explains interrupt remapping and VFIO only to the boundary where they consume IOMMU state; it does not replace the interrupt or virtualization chapters.

**Hardware context: DMA and cache coherence.** The CPU does not read and write main memory directly on every access; it operates through private caches that hold copies of cache lines. A device performing direct memory access (DMA) places transactions on the I/O bus, which may be translated by an IOMMU, and reaches memory independently of the CPU's caches. On hardware that does not keep those caches coherent with bus traffic, two copies of the same bytes can exist: a newer value in a CPU cache line and an older value in memory, or the reverse. The DMA API's direction argument exists to manage that split by transferring ownership of a buffer between the CPU and the device at defined points.

Two concrete failures make the problem tangible. First, suppose a network adapter writes a received packet into a driver-allocated buffer, and the CPU still holds a stale cached line covering part of that buffer. If the hardware does not snoop or invalidate that line, a subsequent CPU read returns the old contents instead of the packet, and a later eviction of the stale line can overwrite what the device wrote. Mapping the buffer for `DMA_FROM_DEVICE` tells the kernel that the device is about to become the writer, so cache maintenance or a bounce buffer must ensure the CPU's stale view cannot mask the device's write; the CPU may read the data only after ownership returns through `dma_sync_single_for_cpu()` or an unmap (§25.3.6). Second, suppose the CPU builds a transmit descriptor or packet in a cache line that has not yet been written back, and the device reads that buffer from memory. The device sees the old bytes and transmits garbage or a stale descriptor. Mapping for `DMA_TO_DEVICE` orders the CPU's writes before the device reads them, typically by flushing the line or copying through a bounce buffer, and the CPU must not modify the buffer again while the device may still be reading it. `DMA_BIDIRECTIONAL` covers buffers that both sides read and write, at the cost of maintaining both directions.

What "coherent" hardware guarantees is precisely that this explicit maintenance is unnecessary: bus transactions snoop CPU caches so the device and the CPU observe a single consistent view of memory. That is a property of the machine, not a promise of the DMA API. In 7.4 `dev_is_dma_coherent()` has two compile-time shapes at `include/linux/dma-map-ops.h:223-238`. When an architecture selects `CONFIG_ARCH_HAS_SYNC_DMA_FOR_DEVICE`, `CONFIG_ARCH_HAS_SYNC_DMA_FOR_CPU`, or `CONFIG_ARCH_HAS_SYNC_DMA_FOR_CPU_ALL`, it reads `dev->dma_coherent`, which `device_initialize()` sets from `dma_default_coherent` at `drivers/base/core.c:3249`. Otherwise `dma_default_coherent` is defined as `true` at `include/linux/dma-map-ops.h:234` and `dev_is_dma_coherent()` returns `true` at line 236; x86-64 takes that second path, so `arch_sync_dma_for_device()` and `arch_sync_dma_for_cpu()` maintenance is not invoked for ordinary devices. Consequently `iommu_dma_sync_single_for_cpu()` at `drivers/iommu/dma-iommu.c:1101` and `iommu_dma_sync_single_for_device()` at line 1118 return early when `dev_is_dma_coherent(dev)` holds and no bounce buffer is involved. Coherence does not remove ownership rules, however. When a device has a limited DMA mask or an unaligned buffer, SWIOTLB bounces the transfer through a coherent staging area: `__swiotlb_sync_single_for_device()` at `kernel/dma/swiotlb.c:1747` copies into that area for `DMA_TO_DEVICE` or `DMA_BIDIRECTIONAL`, and `__swiotlb_sync_single_for_cpu()` at line 1761 copies back for `DMA_FROM_DEVICE` or `DMA_BIDIRECTIONAL`. On a noncoherent platform, the same API calls the architecture's flush and invalidate hooks instead. This is why §25.3.1 and §25.3.6 insist on matching the direction to the actual data flow even on a coherent x86-64 system.

**Direction as an ownership contract.** `enum dma_data_direction` at line 5 of `include/linux/dma-direction.h` defines `DMA_BIDIRECTIONAL`, `DMA_TO_DEVICE`, `DMA_FROM_DEVICE`, and `DMA_NONE`. `valid_dma_direction()` at `include/linux/dma-direction.h:12` checks the value, and `dma_map_phys()` at `kernel/dma/mapping.c:153` rejects an invalid direction with `BUG_ON(!valid_dma_direction(dir))` at line 161. The names are written from the device's point of view: `DMA_TO_DEVICE` means the CPU writes and the device reads, while `DMA_FROM_DEVICE` means the device writes and the CPU reads. `dma_info_to_prot()` at `drivers/iommu/dma-iommu.c:736` turns that same contract into page-table permissions. Its direction switch at `drivers/iommu/dma-iommu.c:749-758` maps `DMA_TO_DEVICE` to `IOMMU_READ`, `DMA_FROM_DEVICE` to `IOMMU_WRITE`, `DMA_BIDIRECTIONAL` to both, and a coherent mapping adds `IOMMU_CACHE`. Using `DMA_BIDIRECTIONAL` for a transmit-only buffer grants write permission the device does not need and forces extra synchronization; using `DMA_FROM_DEVICE` for a transmit buffer can discard the CPU's data; using `DMA_TO_DEVICE` for a receive buffer can leave the CPU reading stale cache lines. `DMA_ATTR_SKIP_CPU_SYNC` at `include/linux/dma-mapping.h:37` exists for the narrow case where the caller has already arranged synchronization itself.

The alternative — letting each driver program physical addresses and invoke architecture-specific cache operations — would tie every driver to the bus coherence model, the IOMMU presence, and the bounce-buffer policy of the machine it runs on. The DMA API instead makes direction and buffer lifetime the driver's contract, and lets the kernel select direct mapping, IOMMU translation, or SWIOTLB bounce behind that contract (§§25.3.3–25.3.7). Address translation and cache ownership are the two halves of the same handoff: the driver hands over a buffer with a declared direction, receives a DMA address valid for the device, and does not touch that buffer again until the handoff is reversed.

### 25.1.1 Ownership boundary

[23-device-model-and-drivers.md](23-device-model-and-drivers.md) owns `struct device`, `struct bus_type`, driver binding, and the `dma_configure` hook. This chapter consumes those names. When `really_probe()` at `drivers/base/dd.c:653` calls `dev->bus->dma_configure` at lines 689-690, it enters a bus-specific DMA setup path; this chapter explains what the IOMMU side of that path does, not how the driver core matches a driver to a device.

[10-interrupts-and-exceptions.md](10-interrupts-and-exceptions.md) owns MSI and MSI-X delivery, irq domains, and the CPU-side interrupt path. This chapter names interrupt remapping because it is an IOMMU feature, but it stops before re-deriving how an MSI becomes an interrupt descriptor or how a handler is invoked. [29-virtualization.md](29-virtualization.md) owns virtualization mechanisms and discusses virtio-IOMMU interaction in [section 29.6.3](29-virtualization.md#2963-interaction-with-iommu-and-dma); this chapter does not describe guest execution. [24-char-and-block-drivers.md](24-char-and-block-drivers.md) owns device-node registration and operation dispatch, while this chapter explains the DMA calls a driver may make after its device is live. [20-block-layer.md](20-block-layer.md) owns queue limits such as segment boundaries; this chapter consumes those limits only where they influence IOVA allocation.

The boundary for userspace assignment is deliberately narrow. VFIO is presented as a gated consumer of IOMMU groups and domains. The section explains `struct vfio_device`, registration, and the first step of attaching a group to a domain; it does not describe VFIO container internals, device cdev lifetimes, or the full user API. IOMMUFD is named as the modern userspace API and as not enabled in the reference configuration, but its object model is left to the official documentation and to virtualization consumers.

### 25.1.2 Reference configuration in one paragraph

The source of truth is the Linux 7.4 source tree. The reference configuration is upstream `arch/x86/configs/x86_64_defconfig`. It sets `CONFIG_AMD_IOMMU = y` at line 230 and `CONFIG_INTEL_IOMMU = y` at line 231, so both x86 IOMMU DMA-translation implementations are compiled in and are active IOMMU paths for devices placed under their control. It explicitly leaves `CONFIG_INTEL_IOMMU_DEFAULT_ON` not set at line 232. `CONFIG_IOMMU_SUPPORT` is enabled by `default y` at `drivers/iommu/Kconfig:14-17` with no literal defconfig line. `CONFIG_IOMMU_DEFAULT_DMA_LAZY` is selected by the X86 choice default at `drivers/iommu/Kconfig:95-100` (its config block is at `drivers/iommu/Kconfig:122-135`), also with no literal defconfig line. `CONFIG_IRQ_REMAP` is `=y` at `arch/x86/configs/x86_64_defconfig:233`, so interrupt remapping is compiled in and active by default on the reference build. In contrast, `CONFIG_VFIO` and `CONFIG_IOMMUFD` are NOT SET and are therefore described as gated mechanisms rather than reference-config behavior.

## 25.2 Key data structures

### 25.2.1 The device-side DMA and IOMMU fields

Chapter 23 established that `struct device` is the common driver-model object. For this chapter, its DMA and IOMMU fields are the interface between the device model and translation. The fields `dma_mask`, `coherent_dma_mask`, `bus_dma_limit`, and `dma_range_map` describe the addresses the device can reach. A DMA mask is not advisory: `dma_map_phys()` returns `DMA_MAPPING_ERROR` when `dev->dma_mask` is absent at `kernel/dma/mapping.c:153`. `iommu_dma_alloc_iova()` at `drivers/iommu/dma-iommu.c:761` combines the device mask with `bus_dma_limit` at lines 776-779.

The field `iommu_group` links the device to an isolation group. The private `dev->iommu` object carries the firmware specification and the driver-private IOMMU state. The field `dma_iommu` is a boolean used by the generic DMA layer: `use_dma_iommu()` returns it when `CONFIG_IOMMU_DMA` is enabled at `include/linux/iommu-dma.h:13-17`. `iommu_setup_dma_ops()` at `drivers/iommu/dma-iommu.c:2166-2183` sets it from `iommu_is_dma_domain(domain)` via `dev_assign_dma_iommu()`. If the domain is not a DMA API domain, the device keeps the platform DMA operations; if cookie initialization fails, the code warns and clears `dev->dma_iommu` with `dev_clear_dma_iommu()` at lines 2179-2182.

This layout explains why a driver does not select an IOMMU by writing to a device register. The bus and IOMMU core establish the device's group and default domain during DMA setup; the driver then calls the DMA API with the `struct device *` it already received during probe.

### 25.2.2 `struct iommu_domain`

`struct iommu_domain` is declared at `include/linux/iommu.h:223`. It is the kernel's abstract I/O address space. Its `type` field identifies the translation policy: `IOMMU_DOMAIN_BLOCKED`, `IOMMU_DOMAIN_IDENTITY`, `IOMMU_DOMAIN_UNMANAGED`, `IOMMU_DOMAIN_DMA`, `IOMMU_DOMAIN_DMA_FQ`, and the SVA, platform, and nested forms are defined at `include/linux/iommu.h:211-221`. A paging domain is one whose type contains `__IOMMU_DOMAIN_PAGING`; `IOMMU_DOMAIN_UNMANAGED` is the plain paging form, while `IOMMU_DOMAIN_DMA` adds the `__IOMMU_DOMAIN_DMA_API` bit used by the DMA layer.

The `ops` field points at `struct iommu_domain_ops`, and `dirty_ops` points at optional dirty-tracking operations. The `owner` field records which `struct iommu_ops` allocated the domain, which matters when a domain is attached to a device: equality of owner is one of the compatibility checks in `domain_iommu_ops_compatible()` at `drivers/iommu/iommu.c:2342-2353`. The `pgsize_bitmap` and `geometry` fields describe the page sizes and aperture available to the allocator and to the IOVA layer. The `cookie_type` union is how a domain carries subsystem-specific state: an `iommu_dma_cookie` for DMA IOVA management, an MSI cookie, an IOMMUFD hardware pagetable, a fault handler, or an SVA `mm_struct` and domain list.

The presence of the cookie union is one reason not to equate an IOMMU domain with a page table alone. A page table maps IOVA to physical address; a kernel DMA domain also owns an IOVA allocator, flush state, reserved-region handling, and possibly deferred invalidation. The core frees that state in `iommu_domain_free()` at `drivers/iommu/iommu.c:2127-2145`, which calls `iommu_put_dma_cookie()`, `iommu_put_msi_cookie()`, or an SVA cleanup before invoking the driver's `free` callback.

### 25.2.3 `struct iommu_domain_ops` and `struct iommu_ops`

`struct iommu_domain_ops` at `include/linux/iommu.h:787` is the per-domain hardware interface. Its `attach_dev` and `set_dev_pasid` methods bind a device or a PASID to the domain. Its `map_pages` method maps a physically contiguous run of pages of one size, while `unmap_pages` removes a run. The `flush_iotlb_all`, `iotlb_sync_map`, and `iotlb_sync` methods control hardware translation-lookaside invalidation. `iova_to_phys` provides reverse lookup, which `iommu_dma_unmap_phys()` uses at `drivers/iommu/dma-iommu.c:1254` to find the physical address for cache synchronization before unmapping. `enforce_cache_coherency`, `set_pgtable_quirks`, and `free` complete the table.

`struct iommu_ops` at `include/linux/iommu.h:695` is the per-driver interface. The fields relevant here are `domain_alloc_identity`, `domain_alloc_paging_flags`, `domain_alloc_paging`, `probe_device`, `release_device`, `probe_finalize`, `device_group`, `get_resv_regions`, `def_domain_type`, and `default_domain_ops`. The two paging allocator fields at `include/linux/iommu.h:705-708` are the key 7.4 correction to older material: there is a flags-aware allocator and a zero-flag convenience allocator, but the old generic domain allocator name is not part of this interface.

A driver can choose a default domain type through `def_domain_type`, and it can provide static identity, blocked, or default domains. The comment at `include/linux/iommu.h:687-689` warns that `default_domain` is legacy and should not be used in new drivers. The core still honors it in `iommu_group_alloc_default_domain()` at `drivers/iommu/iommu.c:1758`, but the normal path allocates through the paging helpers.

### 25.2.4 `struct iommu_group`

`struct iommu_group` is deliberately opaque in `include/linux/iommu.h:36`; its concrete definition is private to `drivers/iommu/iommu.c:53`. It contains a kobject and a `devices_kobj`, a list of member devices, a PASID xarray, a mutex, vendor data, a numeric ID, and three domain pointers: `default_domain`, `blocking_domain`, and `domain`. The group is the isolation unit. Devices that cannot be proven independent of one another are placed in the same group and therefore share a domain attachment.

`iommu_group_alloc()` at `drivers/iommu/iommu.c:1072` allocates the group, assigns an ID from an IDA, creates the sysfs kobject, creates a `devices` child kobject, and adds `reserved_regions` and `type` attributes. `iommu_group_add_device()` at line 1329 records the device in `dev->iommu_group` and links it into the group list. `iommu_group_get()` and `iommu_group_put()` at lines 1429 and 1461 manipulate the reference count through `devices_kobj`. These functions are used by the core, by vendor drivers, and by consumers such as VFIO.

The distinction between `default_domain` and `domain` is important. `default_domain` is the domain that the kernel owns for normal DMA API use. `domain` is the domain currently attached to the group, which may be the default domain, a blocking domain, or a domain supplied by a consumer. `iommu_get_domain_for_dev()` at `drivers/iommu/iommu.c:2267-2276` returns `group->domain`, while `iommu_get_dma_domain()` at lines 2326-2329 returns `group->default_domain`. A driver using the DMA API should not replace the default domain behind the core's back; a consumer such as VFIO explicitly claims the group and attaches its own domain.

### 25.2.5 `struct dma_map_ops` and the x86 `dma_ops` global

`struct dma_map_ops` lives in `include/linux/dma-map-ops.h:16`, not in `include/linux/dma-mapping.h`. The header says explicitly at lines 2-5 that it is for implementations of DMA operations, not for drivers merely using the DMA API. The table contains allocation and freeing methods, `map_page` and `unmap_page`, `map_sg` and `unmap_sg`, resource mapping, sync methods for single mappings and scatterlists, cache synchronization, mask helpers, and maximum mapping size helpers.

On x86, the global `dma_ops` pointer is declared at `arch/x86/kernel/pci-dma.c:23`. It is a fallback architecture operation table. The same file detects hardware and bounce buffering in `pci_iommu_alloc()` at lines 96-107: it calls `pci_swiotlb_detect()`, GART hole initialization, `amd_iommu_detect()`, `detect_intel_iommu()`, and `swiotlb_init()`. A Xen path can assign `xen_swiotlb_dma_ops` at line 86. The later `pci_iommu_init()` at lines 170-187 invokes the architecture's IOMMU init hook and either prints SWIOTLB information or exits SWIOTLB.

The presence of `dma_ops` does not mean every DMA call goes through that table. In 7.4 the generic layer first asks whether direct mapping is appropriate, then asks whether `use_dma_iommu()` is true, and only then falls back to the operation table. This is why a correct description of x86 DMA must mention both `dma_ops` and the IOMMU DMA path.

### 25.2.6 `struct iommu_dma_cookie` and `struct iova_domain`

The DMA cookie is declared in `drivers/iommu/dma-iommu.c:60`; it embeds `struct iova_domain` and stores state such as the free-list granule, the DMA domain used for deferred flushing, and MSI bookkeeping. `iommu_dma_init_domain()` initializes the IOVA domain from the domain geometry at `drivers/iommu/dma-iommu.c:676-712`, calling `init_iova_domain()` and `iova_domain_init_rcaches()`. The IOVA allocator is what turns a device mask and buffer size into a valid DMA address.

`iommu_dma_alloc_iova()` at `drivers/iommu/dma-iommu.c:761-805` is where policy becomes an address. It clamps the requested limit by `dev->bus_dma_limit`, respects a forced aperture, and tries the 32-bit PCI range before using a wider address when the device supports one and the PCI 32-bit workaround is active. `iommu_dma_free_iova()` at lines 807-822 either queues the range for deferred reuse or returns it immediately with `free_iova_fast()`. This is the mechanism behind the distinction between a DMA address and a physical address: the DMA address is chosen from the I/O address space and backed by a page-table entry.

### 25.2.7 Interrupt-remapping operation table

`struct irq_remap_ops` is declared at `drivers/iommu/irq_remapping.h:27` under `CONFIG_IRQ_REMAP`. It carries a capability word and `prepare`, `enable`, `disable`, `reenable`, and `enable_faulting` callbacks. The provider tables are `intel_irq_remap_ops`, `amd_iommu_irq_ops`, and a hypervisor provider. When `CONFIG_IRQ_REMAP` is not set, the header defines `irq_remapping_enabled` as zero and `disable_irq_post` as one at lines 51-57. The common code still exists, but the compiled behavior is the disabled form.

This is a clean example of a separately configured IOMMU feature. DMA translation and interrupt remapping are both IOMMU capabilities, but they are controlled by different configuration symbols, both `=y` in the reference build.

### 25.2.8 `struct vfio_device`

`struct vfio_device` is declared at `include/linux/vfio.h:39`. It embeds the `struct device` used for lifetime, stores the `struct vfio_device_ops` table, contains group and device-set links under the appropriate configuration, and carries optional migration, logging, debugfs, and IOMMUFD state. The comment above the structure at lines 27-31 explains a device set: devices in a set share a lock around `open_device()` and `close_device()`.

The type contains both public fields, which a bus driver initializes before registration, and private fields marked at `include/linux/vfio.h:59`. A driver should not touch the private fields. `vfio_register_group_dev()` at `drivers/vfio/vfio_main.c:402` is a thin wrapper around the internal registration routine with the real-IOMMU type. The alternative registration for emulated devices is a separate function whose comment at lines 408-411 warns that the user must not be able to trigger unmediated DMA.

### 25.2.9 DMA masks, alignment, and aperture

A DMA mask is the device's answer to the question "which bus addresses can you generate?" The kernel stores it as a pointer in `dev->dma_mask` and the coherent equivalent in `dev->coherent_dma_mask`. Drivers normally set these during probe with the bus helper provided for that purpose; the driver core and bus code then use them whenever a mapping is created. `dma_map_phys()` refuses to proceed when `dev->dma_mask` is null, because without a mask there is no way to know whether a returned address is usable.

`struct iommu_domain_geometry` adds constraints on the IOMMU side. Its `aperture_start`, `aperture_end`, and `force_aperture` fields bound the IOVA space that a domain can represent. `iommu_dma_alloc_iova()` at `drivers/iommu/dma-iommu.c:761` handles the limit calculation. Its body at `drivers/iommu/dma-iommu.c:776-779` starts with the requested DMA limit, combines it with `dev->bus_dma_limit` through `min_not_zero()`, and then clamps to `geometry.aperture_end` when the aperture is forced. This is why a wide device mask does not guarantee a wide IOVA: the IOMMU hardware and the bus topology both get a vote.

Alignment is expressed in pages, not bytes. `iova_shift()` gives the allocator's shift, and `iommu_dma_alloc_iova()` is defined at `drivers/iommu/dma-iommu.c:761`. The byte size is converted into an IOVA length with `size >> shift` at `drivers/iommu/dma-iommu.c:773-774`. The returned IOVA is shifted back at line 804. `iommu_dma_map_phys()` checks `iova_unaligned()` before deciding whether a bounce buffer is needed at lines 1232-1239. `iommu_dma_map_sg()` uses `dma_get_seg_boundary()` at line 1424 to avoid concatenating segments across a boundary the device cannot cross. `iommu_dma_alloc()` uses `dev->coherent_dma_mask` at line 975 because coherent allocations and streaming mappings can have different address capabilities.

The 32-bit PCI workaround in `iommu_dma_alloc_iova()` deserves special attention. Even on a 64-bit-capable system, the allocator first attempts an address below `DMA_BIT_MASK(32)` when `dev->iommu->pci_32bit_workaround` is set at `drivers/iommu/dma-iommu.c:792-800`. Only when that pool is exhausted does it clear the workaround and emit a notice that the device is using wider DMA addresses. The code comment at lines 781-790 explains the reason: enough hardware and firmware bugs remain that staying below four GiB is safer when it is possible. This is a policy decision implemented in the IOVA allocator, not a property of the driver's buffer.

A driver can make the allocator's job easier by setting an accurate mask and by avoiding unnecessary alignment constraints. `iommu_dma_map_phys()` obtains the device mask with `dma_get_mask()` at line 1226; `iommu_dma_alloc()` passes the coherent mask at line 975; `iommu_dma_map_sg()` passes `dma_get_mask(dev)` at line 1526. `__iommu_dma_map()` at `drivers/iommu/dma-iommu.c:847` performs the mapping. When `dma_get_min_align_mask()` exceeds the IOVA allocator's granule, it warns and returns `DMA_MAPPING_ERROR` at `drivers/iommu/dma-iommu.c:861-863`. The error is not a hint that the IOMMU failed; it is a rejection of an alignment request the IOVA allocator cannot satisfy.

The maximum mapping size follows the same layering. `dma_max_mapping_size()` at `kernel/dma/mapping.c:996-997` asks `iommu_dma_max_mapping_size()` when the IOMMU path is active; in 7.4 the optimal-size helper is `dma_max_opt_mapping_size()` at `kernel/dma/mapping.c:1015-1027`, which asks `iommu_dma_max_opt_mapping_size()` (`drivers/iommu/dma-iommu.c:1786`) for the IOVA rcache range when `use_dma_iommu()` holds and otherwise consults `ops->max_opt_mapping_size`, finally taking the minimum with `dma_max_mapping_size()`. A storage or network driver that builds large scatterlists should use these helpers rather than assuming the hardware can map an arbitrarily large single operation. Chapter 20 owns the queue limits that consume these values, and chapter 22 shows how DMA-BUF-backed buffers are imported with `DMA_BIDIRECTIONAL` mapping for GPU-memory to raw-NVMe transfers.

Taken together, masks, boundaries, alignment, and aperture explain why the DMA API takes a `struct device *` on every call. The same buffer mapped for two devices can receive two different DMA addresses. One device may be direct-mapped, another may be translated through an IOMMU, and a third may need a bounce buffer because of an alignment or mask constraint. Only the generic layer has all the inputs needed to choose correctly.

## 25.3 The DMA API control flow

### 25.3.1 Coherent and streaming mappings

The DMA API has two broad modes. Coherent allocation, represented by `dma_alloc_coherent()` at `include/linux/dma-mapping.h:622-627`, returns both a CPU address and a DMA handle for a buffer whose memory properties are suitable for device access. It is appropriate for long-lived descriptors and rings. Streaming mapping, represented by `dma_map_single()` and `dma_map_sg()`, transfers ownership of an existing buffer to the device for one operation and returns the DMA address or addresses the device should use.

The choice is not stylistic. A coherent mapping may use different memory attributes and may avoid explicit cache maintenance; a streaming mapping must respect DMA direction so that the kernel can synchronize caches at the correct points. `dma_info_to_prot()` at `drivers/iommu/dma-iommu.c:740-746` translates `DMA_TO_DEVICE` into `IOMMU_READ` and `DMA_FROM_DEVICE` into `IOMMU_WRITE`, with coherence and attributes adding further protection bits. A bidirectional mapping needs both permissions. Using the wrong direction can produce corruption that appears only under cache pressure or on a different machine.

Drivers should also use the managed forms where the device lifetime matches the buffer lifetime. `dmam_alloc_attrs()` at `kernel/dma/mapping.c:93-117` allocates a `struct dma_devres`, calls `dma_alloc_attrs()`, and adds the record with `devres_add()` so that driver detach releases the mapping. This is the DMA counterpart of the managed resources introduced in chapter 23.

### 25.3.2 `dma_map_single()` is a macro

The brief's canonical anchor needs a precise reading. `dma_map_single()` is a macro at `include/linux/dma-mapping.h:611`; it expands to `dma_map_single_attrs()` with an attribute value of zero. The implementation of `dma_map_single_attrs()` is at `include/linux/dma-mapping.h:527-537`. It first rejects vmalloc-backed pointers with `dev_WARN_ONCE()` because remapped memory is not safe for this path, calls `debug_dma_map_single()`, and then calls `dma_map_page_attrs()` with `virt_to_page(ptr)` and `offset_in_page(ptr)`.

This sequence has two consequences. First, the streaming single-buffer API is a page mapping with an offset, not a separate hardware mechanism. Second, the attributes form is the real implementation; the short name is a convenience wrapper. The same pattern appears for unmap, scatterlist, and page mapping at `include/linux/dma-mapping.h:612-616`. A driver that needs attributes should call the `_attrs` form directly rather than trying to combine the short macro with extra flags.

`dma_unmap_single_attrs()` at `include/linux/dma-mapping.h:539-543` forwards to `dma_unmap_page_attrs()`, which validates the attribute and calls `dma_unmap_phys()` at `kernel/dma/mapping.c:230-238`. The symmetry matters: every successful streaming map must be unmapped with the same device, address, size, and direction.

### 25.3.3 The generic dispatch in `dma_map_phys()`

`dma_map_page_attrs()` at `kernel/dma/mapping.c:189-204` converts a page and offset into a physical address and calls `dma_map_phys()`. That function at `kernel/dma/mapping.c:153-186` is the routing point. It obtains the operations with `get_dma_ops(dev)`, checks the DMA direction and mask, and then chooses among three paths:

1. If `dma_map_direct()` says the device can be addressed directly, or the architecture provides a direct mapping for the physical range, it calls `dma_direct_map_phys()`.
2. If `use_dma_iommu(dev)` is true, it calls `iommu_dma_map_phys()`.
3. Otherwise, for MMIO it calls `ops->map_resource`, and for ordinary memory it calls `ops->map_page`.

The unmap path mirrors this at `kernel/dma/mapping.c:206-228`. Scatterlist mapping follows the same pattern in `__dma_map_sg_attrs()` at lines 240-258: direct mapping first, IOMMU DMA second, operation table third. Sync operations at lines 386-438 also consult `use_dma_iommu()` before falling back to architecture or operation-table hooks.

This ordering dispels a common misconception. The global `dma_ops` pointer is not the only way to reach an IOMMU. On x86 with `CONFIG_IOMMU_DMA`, a device marked `dma_iommu` is routed into the IOMMU DMA layer before the fallback operation table is used.

### 25.3.4 IOMMU DMA mapping and IOVA allocation

`iommu_dma_map_phys()` at `drivers/iommu/dma-iommu.c:1218-1252` performs the IOMMU-backed mapping. It computes protection with `dma_info_to_prot()`, obtains the DMA domain with `iommu_get_dma_domain()`, and retrieves the cookie. If SWIOTLB is required and the physical buffer is not aligned to the IOMMU granule, it bounces the buffer through `iommu_dma_map_swiotlb()`. For a noncoherent device it performs `arch_sync_dma_for_device()` unless the attributes request a skip. It then calls `__iommu_dma_map()`.

`__iommu_dma_map()` at `drivers/iommu/dma-iommu.c:847-876` is the small core of the operation. It handles deferred attachment, rejects unsupported minimum alignment, aligns the size to the IOVA granule, calls `iommu_dma_alloc_iova()`, and then calls `iommu_map(domain, iova, phys - iova_off, size, prot, GFP_ATOMIC)`. If mapping fails, it frees the IOVA. On success it returns the allocated IOVA plus the original offset, so the device sees an address that preserves the buffer's internal alignment.

`iommu_map()` at `drivers/iommu/iommu.c:2708-2723` splits the work into `iommu_map_nosync()` and `iommu_sync_map()`. The first walks the range in page sizes accepted by the domain and calls the driver's `map_pages` operation; the second calls `iotlb_sync_map` if the driver needs a synchronous flush after mapping. If the synchronization fails, the range is unmapped. `iommu_unmap()` at lines 2817-2828 initializes an `iommu_iotlb_gather`, walks the range through `__iommu_unmap()`, and synchronizes the gather. The fast variants let higher layers batch flushes.

### 25.3.5 DMA-address-translation diagram

The diagram below follows one streaming single-buffer mapping from a driver-visible pointer to the address programmed into the device. The direct and operation-table branches are shown because the generic dispatcher really can take them; the highlighted middle branch is the IOMMU translation owned by this chapter.

```mermaid
flowchart LR
    A["Driver has CPU pointer ptr, size, and direction"] --> B["dma_map_single() macro"]
    B --> C["dma_map_single_attrs(): reject vmalloc, debug, compute page and offset"]
    C --> D["dma_map_page_attrs(dev, page, offset, size)"]
    D --> E["dma_map_phys(dev, phys, size, dir, attrs)"]
    E --> F{"dma_map_direct(dev, ops)?"}
    F -->|yes| G["dma_direct_map_phys(): DMA address equals an identity-style address"]
    F -->|no| H{"use_dma_iommu(dev)?"}
    H -->|no| I["ops.map_page or ops.map_resource fallback"]
    H -->|yes| J["iommu_dma_map_phys()"]
    J --> K{"SWIOTLB bounce needed for unaligned buffer?"}
    K -->|yes| L["iommu_dma_map_swiotlb(): copy to bounce buffer"]
    K -->|no| M["Use original physical address"]
    L --> N["arch_sync_dma_for_device() if noncoherent"]
    M --> N
    N --> O["__iommu_dma_map(): align size to IOVA granule"]
    O --> P["iommu_dma_alloc_iova(): allocate from struct iova_domain using DMA mask and aperture"]
    P --> Q["iommu_map(domain, iova, phys, size, prot)"]
    Q --> R["domain.ops.map_pages(): vendor driver installs I/O page-table entries"]
    R --> S["Return iova plus offset as dma_addr_t"]
    G --> S
    I --> S
    S --> T["Driver programs DMA address into device"]
    T --> U["Device issues DMA request with IOVA"]
    U --> V["IOMMU looks up domain page table and translates IOVA to physical address"]
    V --> W["Memory access completes"]
    W --> X["dma_unmap_single() reverses sync, unmap, IOVA free, and bounce cleanup"]
```

The diagram deliberately separates the returned address from the physical page. The CPU never dereferences the DMA address, and the device never receives the kernel virtual address. The IOVA allocation step is also where the device mask and IOMMU aperture become visible policy rather than abstract constraints.

### 25.3.6 Scatterlists, coherent buffers, and cache ownership

`dma_map_sg()` is a macro at `include/linux/dma-mapping.h:613`; the generic implementation goes through `dma_map_sg_attrs()` and `__dma_map_sg_attrs()` at `kernel/dma/mapping.c:240-258`. When `use_dma_iommu()` is true, `iommu_dma_map_sg()` at `drivers/iommu/dma-iommu.c:1413-1435` takes over. It obtains the domain and cookie, computes protection, checks for deferred attachment, and may use a SWIOTLB scatterlist path. Otherwise it synchronizes the scatterlist for the device, computes the IOVA space needed after alignment, and calls `iommu_map_sg()`. The comment at lines 1406-1412 explains the complexity: DMA clients pass arbitrary buffer layouts, while the IOMMU API requires page-aligned segments.

The scatterlist DMA fields are temporarily repurposed during this process. `__finalise_sg()` at `drivers/iommu/dma-iommu.c:1285-1347` writes `sg_dma_address` and `sg_dma_len`, concatenating adjacent segments when boundaries allow. On failure, `__invalidate_sg()` at lines 1353-1370 restores the original list and marks DMA fields invalid. This is why a driver must not treat a scatterlist as an ordinary CPU-side list between map and unmap.

DMA-BUF is the shared-buffer path that connects this DMA contract to buffers exported by another device, such as a GPU allocation read by a storage controller. An importer attaches a `struct dma_buf` to its `struct device` with `dma_buf_attach()` (`include/linux/dma-buf.h:556`) and obtains a scatterlist of device-ready DMA addresses with `dma_buf_map_attachment()` at `include/linux/dma-buf.h:574`; the exporter's `map_dma_buf()` callback (`include/linux/dma-buf.h:171`) is responsible for producing an `sg_table` whose `sg_dma_address` entries are valid for the importing device, including peer-to-peer mappings when the interconnect supports them. The pairing of `dma_buf_map_attachment()` and `dma_buf_unmap_attachment()` is the DMA-BUF analogue of the map/unmap ownership contract above: the CPU must not touch the imported buffer until the direction is reversed or the mapping is released, and `dma_max_opt_mapping_size()` can bound the IOVA ranges used when building large mappings. `CONFIG_IO_URING` is enabled by `default y` at `init/Kconfig:1768-1773`, with no literal defconfig line. On the block side, `blkdev_init_dma_buf_io_ctx()` (`block/fops.c:1005`) only validates `O_DIRECT` and the buffer size before delegating through `disk->fops->init_dma_buf_io_ctx` → `nvme_init_dma_buf_io_ctx()` (`drivers/nvme/host/core.c:2729`) → `ctrl->ops->init_dma_buf_io_ctx`; the map and copy happen in NVMe's `nvme_dma_buf_io_map()` (`drivers/nvme/host/pci-dmabuf.c:23`, installed as `.map` in `nvme_dma_buf_io_ops` at line 133), which calls `dma_buf_map_attachment()` and copies `sg_dma_address()` into the DMA descriptor list. Chapter 22 describes the `io_uring` registration side; this chapter owns the DMA-address and cache-ownership rules that make the transfer safe.

Coherent allocation is routed similarly. `dma_alloc_attrs()` at `kernel/dma/mapping.c:615-711` consults direct mapping and `use_dma_iommu()`; the IOMMU path calls `iommu_dma_alloc()` at line 670. `iommu_dma_free()` is called at lines 710-711. `dma_mmap_attrs()` and `dma_get_sgtable()` also consult `use_dma_iommu()` at lines 571 and 524-525. The common rule is that the DMA API owns the mapping strategy; the driver supplies the device, size, direction, and lifetime.

Cache ownership is the other half of the contract. `dma_sync_single_for_cpu()` and `dma_sync_single_for_device()` at `include/linux/dma-mapping.h:443-456` call `__dma_sync_single_for_cpu()` and `__dma_sync_single_for_device()` at `kernel/dma/mapping.c:378-409`, which route through `iommu_dma_sync_single_for_cpu()` and `iommu_dma_sync_single_for_device()` when the IOMMU path is active. A driver that reads a buffer after the device has written it must transfer ownership back to the CPU; a driver that reuses a buffer for another device operation must transfer it back to the device. Unmapping normally performs the final CPU synchronization, but long-lived coherent mappings need explicit sync points.

### 25.3.7 A single-buffer walkthrough

It is useful to follow one ordinary streaming mapping end to end, because the API hides several distinct decisions. Suppose a driver has a linear buffer returned by an ordinary allocator, a `struct device *` for a PCI function, a size, and `DMA_TO_DEVICE` as the direction. The driver calls `dma_map_single(dev, ptr, size, DMA_TO_DEVICE)`. The macro expands to `dma_map_single_attrs()` with zero attributes. The implementation rejects a vmalloc pointer, records the mapping for debugging, and converts the pointer into a `struct page *` plus an offset.

The next call, `dma_map_page_attrs()`, converts the page and offset to a physical address and calls `dma_map_phys()`. That function checks the direction and the DMA mask. If direct mapping is allowed, it returns a direct address and the IOMMU is not involved. If `use_dma_iommu()` is true, it calls `iommu_dma_map_phys()`. Otherwise it uses the fallback operation table. The driver cannot observe which branch ran except by the properties of the returned address and the platform's behavior; that is the point of the API.

On the IOMMU branch, `iommu_dma_map_phys()` first checks whether SWIOTLB is required. A device with a limited mask or an unaligned buffer may need a bounce buffer. When the buffer is unaligned relative to the IOMMU granule, `iommu_dma_map_swiotlb()` copies the data into bounce storage and returns the bounce physical address. The code at `drivers/iommu/dma-iommu.c:1234-1235` rejects `DMA_ATTR_MMIO` in this situation because MMIO ranges cannot be copied through a normal bounce buffer. If the device is not DMA-coherent, `arch_sync_dma_for_device()` runs before the page-table entry is installed unless the caller supplied `DMA_ATTR_SKIP_CPU_SYNC`.

`__iommu_dma_map()` then aligns the length, obtains an IOVA from `iommu_dma_alloc_iova()`, and calls `iommu_map()`. The returned DMA address is the IOVA plus the original within-page offset. That offset is important: the IOMMU page table maps whole pages, but the device may be programmed to start partway into the first page. Preserving the offset means the device sees the same byte range the driver described.

The driver now programs the returned `dma_addr_t` into the device's descriptor. From that moment until unmap, the buffer belongs to the device for the declared direction. The CPU may read the buffer for a `DMA_FROM_DEVICE` mapping only after synchronization, and it should not write a `DMA_TO_DEVICE` buffer while the device may be reading it. After the device signals completion, the driver calls `dma_unmap_single()`. That expands to `dma_unmap_single_attrs()`, which reaches `dma_unmap_page_attrs()` and `dma_unmap_phys()`. The IOMMU path translates the DMA address back to a physical address with `iommu_iova_to_phys()`, performs CPU cache synchronization when required, removes the page-table entries, frees or queues the IOVA, and releases any bounce storage.

Failure handling follows the same path in reverse. `DMA_MAPPING_ERROR` is the sentinel for a failed map. In `__iommu_dma_map()` at `drivers/iommu/dma-iommu.c:847`, if `iommu_map()` fails after an IOVA was allocated, it frees the IOVA before returning the error at lines 871-873. If a scatterlist mapping fails partway, the IOMMU DMA layer invalidates the DMA fields so that the caller can retry. A driver must not program a device with a failed DMA address, and it must not unmap an address that was never successfully mapped.

Attributes modify steps without changing the ownership model. `DMA_ATTR_SKIP_CPU_SYNC` suppresses cache maintenance when the caller knows synchronization is unnecessary. `DMA_ATTR_MMIO` marks a physical MMIO mapping and changes the path through `dma_map_phys()` and `iommu_dma_map_phys()`. Other attributes are handled by the generic layer and the architecture. The `_attrs` entry points exist so that this information can be passed explicitly; the short macros are only the zero-attribute case.

The same walkthrough applies to coherent allocation with one difference in lifetime. `dma_alloc_coherent()` returns a CPU pointer and a DMA handle together, and the mapping remains valid until `dma_free_coherent()`. `dmam_alloc_attrs()` adds device-managed cleanup. A long-lived ring buffer is a good coherent-mapping use case; a one-shot packet buffer is a better streaming-mapping use case. Choosing correctly reduces both synchronization cost and the chance of an ownership bug.

Finally, the walkthrough explains why a driver should not cache a physical address as a DMA address. The physical address is an input to the mapping. The DMA address is an output chosen from the device's I/O address space. They may be numerically equal on a direct-mapped system, but equality is a property of that configuration, not a contract.

## 25.4 IOMMU domain and group lifecycle

### 25.4.1 From device probe to IOMMU probe

The driver core's bind path calls the bus `dma_configure` hook before the driver's `probe` method, as shown at `drivers/base/dd.c:689-693`. For PCI, `pci_dma_configure()` at `drivers/pci/pci-driver.c:1732-1767` obtains the host bridge, uses firmware DMA configuration, and then calls `iommu_device_use_default_domain()` unless the driver declares `driver_managed_dma`. The cleanup path calls `iommu_device_unuse_default_domain()` at lines 1769-1775.

The IOMMU core may also enter the bus configuration path from its own probe. The comment in `iommu_init_device()` at `drivers/iommu/iommu.c:469` explains that firmware parsing for some buses is still buried in `dma_configure`, so the IOMMU code invokes it when no firmware specification exists yet. `iommu_init_device()` then obtains the `struct iommu_ops`, calls `probe_device`, links the IOMMU device, and calls the vendor `device_group` operation at lines 500-529. That is where `dev->iommu_group` is established.

`__iommu_probe_device()` at `drivers/iommu/iommu.c:627-707` adds the device to the group, creates direct mappings for firmware-reserved regions, sets or attaches the group domain, and calls `iommu_setup_dma_ops()` when a default domain exists. The public `iommu_probe_device()` at lines 709-725 wraps this with the global probe lock and then calls the vendor `probe_finalize` hook. This sequence is the bridge from the device model in chapter 23 to the IOMMU domain machinery in this chapter.

### 25.4.2 Group formation and reserved regions

A group is not simply a list of devices that happen to use the same IOMMU. The core and vendor drivers use bus topology and isolation properties. The PCI alias and ACS logic begins at `drivers/iommu/iommu.c:1480-1485`, where the comment states that a PCI device is considered isolated only when ACS supports source validation, request redirection, completer redirection, and upstream transaction redirection. If isolation cannot be proven, devices are grouped together because one could issue DMA that appears to come from the other.

Reserved regions are another part of the contract. `struct iommu_resv_region` at `include/linux/iommu.h:306` carries a physical range, protection flags, and a type such as `IOMMU_RESV_DIRECT`, `IOMMU_RESV_DIRECT_RELAXABLE`, `IOMMU_RESV_RESERVED`, `IOMMU_RESV_MSI`, or `IOMMU_RESV_SW_MSI`. `iommu_get_resv_regions()` is declared at `include/linux/iommu.h:965`. Firmware may require an identity mapping for a legacy region; the core must establish that mapping before attaching a device. `iommu_create_device_direct_mappings()` is called from both `__iommu_probe_device()` at `drivers/iommu/iommu.c:627` and `iommu_setup_default_domain()` at line 3186 for that reason. The probe-time call site is `drivers/iommu/iommu.c:671`.

### 25.4.3 Default domains

`iommu_setup_default_domain()` at `drivers/iommu/iommu.c:3148-3242` chooses and installs the group's default domain. It calls `iommu_get_default_domain_type()` with a requested type; zero means automatic selection based on driver and system preferences. It then calls `iommu_group_alloc_default_domain()`. If the resulting domain is a DMA domain, it obtains the DMA cookie with `iommu_get_dma_cookie()` at line 3172.

`iommu_group_alloc_default_domain()` at `drivers/iommu/iommu.c:1758-1794` first honors a legacy static `default_domain` from `struct iommu_ops`. Otherwise, a nonzero request goes directly to `__iommu_group_alloc_default_domain()`. With automatic selection, it tries `iommu_def_domain_type`, then falls back from identity or DMA-FQ defaults to `IOMMU_DOMAIN_DMA`. The fallback warning at lines 1791-1792 is explicit.

`__iommu_group_alloc_default_domain()` at `drivers/iommu/iommu.c:1721-1751` is where paging domains are requested. For a paging request type, it calls `__iommu_paging_domain_alloc_flags()` with `IOMMU_HWPT_ALLOC_PASID` when the device supports PASID. If the driver returns `-EOPNOTSUPP`, it retries with no flags. Identity requests use `__iommu_alloc_identity_domain()` instead. This path shows why `IOMMU_DOMAIN_DMA` is both a paging domain and a DMA API domain: the core asks for paging behavior, then adds the DMA cookie.

### 25.4.4 Explicit paging-domain allocation

Kernel code that needs its own paging domain, rather than the group's default DMA domain, uses `iommu_paging_domain_alloc_flags()` or its wrapper. `iommu_paging_domain_alloc_flags()` is implemented at `drivers/iommu/iommu.c:2119-2125` and calls the internal `__iommu_paging_domain_alloc_flags()` with type `IOMMU_DOMAIN_UNMANAGED`. The no-flags wrapper `iommu_paging_domain_alloc()` is at `include/linux/iommu.h:936-938` and simply passes zero. Both are declared near the other public IOMMU APIs at `include/linux/iommu.h:935-940`.

The internal allocator at `drivers/iommu/iommu.c:2080-2109` performs the real dispatch. It returns `ERR_PTR(-ENODEV)` if the device has no IOMMU. It obtains the driver operations and then chooses:

- `domain_alloc_paging` when flags are zero and the driver supplies that simpler operation;
- `domain_alloc_paging_flags` otherwise, passing the flags and a null user-data pointer;
- the legacy FSL_PAMU allocator only under its own configuration and only with zero flags;
- `ERR_PTR(-EOPNOTSUPP)` when no allocator is available.

It converts a null return into `ERR_PTR(-ENOMEM)` and calls `iommu_domain_init()` to set `type`, `owner`, and default domain operations. This is the authoritative 7.4 allocator. The old generic allocator name from earlier descriptions is stale and should not be used in new code or in documentation of this tree.

### 25.4.5 Vendor implementations

Intel's flags-aware allocator is `intel_iommu_domain_alloc_paging_flags()` at `drivers/iommu/intel/iommu.c:3118-3133`. It rejects user data, prefers a first-stage domain when possible, and falls back to a second-stage domain when the first-stage attempt returns `-EOPNOTSUPP`. The first-stage/second-stage choice reflects scalable-mode capabilities; the driver's helper at lines 3055-3114 rejects unsupported flag combinations, allocates a `struct dmar_domain`, and selects the appropriate domain operations.

AMD's implementation is `amd_iommu_domain_alloc_paging_flags()` at `drivers/iommu/amd/iommu.c:2869-2922`. It accepts only the dirty-tracking and PASID flags, rejects user data and unknown flags, and selects a page-table mode: version 1 for dirty tracking, version 2 for PASID, or the kernel command-line default for an ordinary request. The helper above it, `amd_iommu_domain_alloc_paging_v1()` at `drivers/iommu/amd/iommu.c:2714-2774`, sets the aperture, force-aperture flag, page-size bitmap, type, and default operations.

Both implementations return an `struct iommu_domain` embedded in a larger vendor object. The core does not need to know the vendor structure; it uses `struct iommu_domain_ops` for mapping and attachment and `struct iommu_ops` for domain creation. This separation is what allows the generic DMA layer, VFIO, and IOMMUFD to share the same domain API.

### 25.4.6 Attachment and domain ownership

`iommu_attach_device()` at `drivers/iommu/iommu.c:2191-2215` attaches a single-device group to a domain. It takes the group mutex, requires exactly one device, and calls `__iommu_attach_group()`. `iommu_attach_group()` at lines 2384-2394 is the group-level form. `__iommu_attach_group()` at lines 2355-2370 rejects a group already attached to a non-default, non-blocking domain, checks that the first device has compatible operations, and calls `__iommu_group_set_domain()`.

`iommu_detach_device()` at `drivers/iommu/iommu.c:2247-2264` returns a single-device group to the core-owned domain through `__iommu_group_set_core_domain()`. That helper at lines 2151-2161 chooses the blocking domain when the group has an owner and the default domain otherwise. The owner concept is what prevents two consumers from silently sharing an assigned device.

Ownership is also connected to DMA API safety. The comment at `drivers/iommu/iommu.c:2404-2417` notes that a device requiring `IOMMU_RESV_DIRECT` cannot be placed in a blocking domain, and that this check also blocks VFIO and IOMMUFD assignment. This is an example of firmware constraints overriding a consumer's desired isolation policy.

### 25.4.7 IOMMU domain allocation flowchart

The flowchart below separates the default-domain path used by the kernel from the explicit paging-domain allocator used by consumers. Both converge on the operations supplied by the vendor IOMMU driver.

```mermaid
flowchart TD
    A["Device is probed and enter bus dma_configure"] --> B["IOMMU core initializes device and calls vendor device_group"]
    B --> C["struct iommu_group is assigned to dev.iommu_group"]
    C --> D{"Does group already have a default domain?"}
    D -->|yes| E["Use group.default_domain and call iommu_setup_dma_ops"]
    D -->|no| F["iommu_setup_default_domain(group, target_type)"]
    F --> G["iommu_get_default_domain_type(): explicit or automatic"]
    G --> H["iommu_group_alloc_default_domain()"]
    H --> I{"Paging request or identity request?"}
    I -->|identity| J["__iommu_alloc_identity_domain(): static domain or domain_alloc_identity"]
    I -->|paging| K["__iommu_group_alloc_default_domain()"]
    K --> L{"Device supports PASID?"}
    L -->|yes| M["__iommu_paging_domain_alloc_flags(dev, type, IOMMU_HWPT_ALLOC_PASID)"]
    L -->|no| N["__iommu_paging_domain_alloc_flags(dev, type, 0)"]
    M -->|"returns -EOPNOTSUPP"| N
    N --> R{"dev_has_iommu(dev)?"}
    P["Explicit kernel consumer calls iommu_paging_domain_alloc(dev)"] --> O["iommu_paging_domain_alloc_flags(dev, flags)"]
    O --> Q["__iommu_paging_domain_alloc_flags(dev, IOMMU_DOMAIN_UNMANAGED, flags)"]
    Q --> R
    R -->|no| S["Return ERR_PTR(-ENODEV)"]
    R -->|yes| T{"flags == 0 and domain_alloc_paging present?"}
    T -->|yes| U["Call domain_alloc_paging(dev)"]
    T -->|no| V{"domain_alloc_paging_flags present?"}
    V -->|no| W["Return ERR_PTR(-EOPNOTSUPP)"]
    V -->|yes| X["Call domain_alloc_paging_flags(dev, flags, NULL)"]
    U --> Y["Intel: intel_iommu_domain_alloc_paging_flags()"]
    U --> Z["AMD: amd_iommu_domain_alloc_paging_flags()"]
    X --> Y
    X --> Z
    Y --> AA["Vendor allocates dmar_domain or protection_domain"]
    Z --> AA
    AA --> AB["iommu_domain_init(): set type, owner, default_domain_ops"]
    AB --> AC["Return struct iommu_domain or ERR_PTR"]
    J --> AD["Get DMA cookie if dma domain"]
    AC --> AD
    AD --> AE["Map firmware-reserved direct regions"]
    AE --> AF["Attach domain to group"]
    AF --> E
    E --> AG["dev.dma_iommu = iommu_is_dma_domain(domain); init IOVA cookie"]
```

The two paths differ in intent. The default path is automatic and tied to driver binding; the explicit path is requested by code that needs an unmanaged paging domain. The allocator checks are identical at the point where they matter.

### 25.4.8 Faults and IOTLB coherence

When a device issues a DMA request that has no valid translation, the vendor driver reports the event through `report_iommu_fault()` at `drivers/iommu/iommu.c:2933-2947`. The function invokes a registered handler only when the domain's cookie type is `IOMMU_COOKIE_FAULT_HANDLER`, traces the event otherwise, and returns `-ENOSYS` when no handler accepts it. Fault handling is therefore an explicit capability, not an implicit page fault from the CPU's point of view.

IOTLB coherence is handled by the domain operations. `iommu_map()` synchronizes after mapping, `iommu_unmap()` gathers and synchronizes after unmapping, and the fast forms allow a caller to batch synchronization. The DMA layer uses those hooks in `__iommu_dma_map()` and `__iommu_dma_unmap()`. For lazy translated DMA, unmapping may queue an IOVA and defer flushing; for strict translated DMA, invalidation is immediate. The Kconfig help at `drivers/iommu/Kconfig:122-135` states that lazy flushing trades reduced isolation for performance and falls back to strict behavior if the driver does not support it.

### 25.4.9 Operational consequences of group and domain ownership

The group is the unit that prevents a security boundary from being drawn in the wrong place. If two PCI functions are in one group, they share an attached domain. A consumer cannot attach one function to a restricted domain while leaving the other in the kernel's default domain, because the hardware may not distinguish their transactions. This is why the isolation checks in `drivers/iommu/iommu.c:1480-1485` matter before any domain is created, and why VFIO documentation begins with groups rather than devices.

The kernel's normal DMA API path uses the group's default domain. `drivers/iommu/iommu.c:2326` implements `iommu_get_dma_domain()`, which returns `group->default_domain`; `iommu_setup_dma_ops()` uses that domain to decide whether the device's DMA goes through the IOMMU path at `drivers/iommu/dma-iommu.c:2166-2176`. By contrast, `iommu_get_domain_for_dev()` returns `group->domain`, which may be a different domain installed by a consumer. Confusing those two accessors is a common source of bugs in code that spans the DMA API and the IOMMU API.

`iommu_attach_device()` is intentionally limited. It takes the group mutex and requires `list_count_nodes(&group->devices) == 1` at `drivers/iommu/iommu.c:2204-2209`. If the group has more than one device, the caller must use `iommu_attach_group()` so that every member is covered. This is not a cosmetic rule: attaching only one device in a multi-device group would leave another device with a translation that can bypass the intended isolation.

Detachment is equally specific. `iommu_detach_device()` verifies that the domain being detached is the group's current domain and again requires a single-device group at `drivers/iommu/iommu.c:2255-2259`. It then calls `__iommu_group_set_core_domain()`, which chooses `blocking_domain` when the group has an owner and `default_domain` otherwise. Returning to the blocking domain is the safe idle state for assigned hardware, because no stale consumer mapping remains active.

The DMA API and an explicit consumer domain should not be mixed casually. A driver using `dma_map_single()` expects the kernel to own IOVA allocation and page-table entries. A consumer that calls `iommu_paging_domain_alloc()` and `iommu_attach_group()` takes responsibility for those decisions. That is why VFIO builds its own IOVA bitmap and maps pinned pages into the attached domain rather than calling the ordinary streaming DMA API on behalf of userspace.

Domain changes can also be driven from userspace through sysfs in configurations that expose IOMMU interfaces. The comment at `drivers/iommu/iommu.c:3244-3247` states that changing the default domain requires unbinding drivers from devices in the group, except for a DMA to DMA-FQ transition. The reason is lifetime: an active driver may hold DMA mappings created against the old domain. Replacing the domain underneath those mappings would invalidate addresses the device may still be using.

Firmware-reserved regions add another constraint. If a device requires `IOMMU_RESV_DIRECT`, the core cannot place it in a blocking domain, as shown at `drivers/iommu/iommu.c:2404-2417`. The same check excludes assignment paths that would remove the required identity mapping. This is a concrete example of firmware describing a hardware requirement that outranks a generic isolation preference.

The practical rule for kernel developers is simple. Use the DMA API for device drivers. Use the IOMMU API only when the code is explicitly managing an I/O address space, such as an assignment backend or an advanced subsystem. When crossing that boundary, identify the group, identify whether the domain is the default or a consumer-owned domain, and respect the group mutex and ownership checks.

## 25.5 Interrupt remapping is an IOMMU feature

### 25.5.1 Configuration boundary

Interrupt remapping is compiled in under `CONFIG_IRQ_REMAP`. Its Kconfig entry at `drivers/iommu/Kconfig:202-209` depends on X86_64, I/O APIC support, PCI MSI, and ACPI, and selects `IRQ_MSI_LIB`. The reference configuration sets `CONFIG_IRQ_REMAP = y` at `arch/x86/configs/x86_64_defconfig:233`, so interrupt remapping is compiled in and available on the reference x86_64 build. The provider selected at boot still depends on detected hardware and boot parameters.

This distinction is visible in the code. Under `CONFIG_IRQ_REMAP`, `struct irq_remap_ops` and the provider declarations are real declarations; without it, `drivers/iommu/irq_remapping.h:51-57` defines `irq_remapping_enabled` as zero and `disable_irq_post` as one. In the reference build the enabled declarations apply, while `irq_remapping_enabled` becomes nonzero only if `irq_remapping_prepare()` and `irq_remapping_enable()` succeed at boot.

### 25.5.2 Common selection and provider split

The common code at `drivers/iommu/irq_remapping.c:20-30` owns `irq_remapping_enabled`, `irq_remap_broken`, and the selected `remap_ops`. Boot parameters are parsed by `setup_nointremap()` at line 50 and `setup_irqremap()` at line 57. `irq_remapping_prepare()` at lines 100-118 selects Intel operations first when `CONFIG_INTEL_IOMMU` is enabled and `prepare()` succeeds, then AMD operations when `CONFIG_AMD_IOMMU` is enabled and `prepare()` succeeds, and then a hypervisor provider. `irq_remapping_enable()` at lines 120-133 calls the provider's `enable` callback and modifies architecture operations if remapping became active.

The Intel implementation is in `drivers/iommu/intel/irq_remapping.c`. `intel_irq_remap_ops` is defined at line 1113; `intel_prepare_irq_remapping()` is at line 700; `intel_enable_irq_remapping()` is at line 797 and sets `irq_remapping_enabled = 1` at line 815. `iommu_set_irq_remapping()` at line 458 and `iommu_enable_irq_remapping()` at line 486 program the hardware. The AMD implementation is in `drivers/iommu/amd/iommu.c` and `drivers/iommu/amd/init.c`; there is no separate AMD interrupt-remapping C file with the same name as the Intel one. The common AMD operations are exported as `amd_iommu_irq_ops` at `drivers/iommu/irq_remapping.h:48`.

### 25.5.3 Where the IOMMU boundary stops

Interrupt remapping changes how an interrupt message is routed and validated. It does not change the driver's basic `request_irq()` contract, and it does not move MSI composition into this chapter. Chapter 10 owns the interrupt descriptor, the irq domain, and the path from an interrupt message to a handler. This chapter owns only the observation that an IOMMU can also remap interrupt messages and that the capability is independently gated.

A practical consequence is that an IOMMU can protect both data and control paths, and on the reference build both DMA translation and interrupt remapping are compiled in. A system with `CONFIG_AMD_IOMMU = y`, `CONFIG_INTEL_IOMMU = y`, and `CONFIG_IRQ_REMAP = y` can use DMA translation together with remapped interrupt messages, subject to hardware detection and boot parameters; chapter 10 still owns the driver-facing MSI composition and interrupt-handler path.

### 25.5.4 What remapping changes and what it does not

Interrupt remapping adds a translation and validation step between a device's interrupt message and the CPU's interrupt handling. The provider hardware can check the source identifier of the requesting device, choose the destination APIC or processor, and in some implementations support posted interrupts. `irq_remapping_cap()` at `drivers/iommu/irq_remapping.c:91-98` exposes capabilities from the selected `remap_ops`, and returns false when no provider is selected or posting is disabled. The capability word is provider-specific; the common code only asks whether a bit is present.

Boot parameters act before the provider is selected. `setup_nointremap()` at line 50 sets `disable_irq_remap`, and `setup_irqremap()` at lines 57-84 accepts `on`, `off`, `nosid`, `no_x2apic_optout`, `nopost`, and, under a further configuration, a posted-interrupt option. `irq_remapping_prepare()` refuses to select a provider when `disable_irq_remap` is set at lines 102-103. This is why reading `irq_remapping_enabled` alone is not enough to understand a boot: the boot arguments may have disabled the mechanism, or the hardware may have failed preparation.

Failure handling is explicit. `set_irq_remapping_broken()` at lines 86-89 records a broken state. `irq_remap_enable_fault_handling()` at lines 149-160 does nothing when remapping is not enabled and otherwise registers a CPU hotplug callback from the provider. `panic_if_irq_remap()` at lines 163-167 panics with a caller-supplied message when remapping is active. Those behaviors are specific to interrupt delivery and do not apply to DMA faults, which use `report_iommu_fault()` and the domain fault handler described earlier.

The ownership boundary remains firm. Chapter 10 owns the format of an MSI message, the irq domain that allocates an interrupt, and the handler invoked on the CPU. This chapter does not repeat that material because remapping changes the route and validation of the message, not the driver-facing interrupt API. A driver still calls the same request and free interfaces; it does not call an IOMMU function to describe each interrupt.

That separation also explains the configuration split. DMA translation is part of the reference IOMMU configuration, and interrupt remapping is enabled alongside it by `CONFIG_IRQ_REMAP = y`. Enabling DMA translation does not automatically change interrupt delivery, and enabling interrupt remapping does not by itself create DMA domains. Both consume IOMMU hardware, but they are distinct kernel subsystems with distinct gate symbols.

## 25.6 VFIO basics: a gated consumer of groups and domains

### 25.6.1 Configuration boundary

`CONFIG_VFIO` is NOT SET in the reference configuration. Its entry at `drivers/vfio/Kconfig:2-14` is defaultless and has no literal defconfig line. `CONFIG_VFIO_MDEV` is also NOT SET: the select site in the graphics driver configuration is under an option that depends on `CONFIG_VFIO` and virtualization support, both absent here. `CONFIG_IOMMUFD` is also NOT SET; its entry at `drivers/iommu/iommufd/Kconfig:6-16` has `default n` and provides `/dev/iommu` only when enabled.

The chapter therefore describes VFIO and IOMMUFD as mechanisms a kernel can build, not as behavior present in the reference boot. This matters because their user interfaces and security properties depend on those configuration symbols.

### 25.6.2 Device registration boundary

A VFIO bus driver allocates and initializes a `struct vfio_device`, supplies `struct vfio_device_ops`, and registers it. `vfio_register_group_dev()` at `drivers/vfio/vfio_main.c:402-406` registers a device with a real IOMMU backing. The internal registration path sets the reference count, registers group state, initializes debugfs, and returns before user references can begin, as shown at lines 386-396. `vfio_unregister_group_dev()` at lines 421-450 removes group and device visibility, drops the registration reference, and waits for open file descriptors to finish.

`struct vfio_device` embeds a normal `struct device` for lifetime and a `struct cdev` under the device-cdev configuration. It also contains a pointer to `struct kvm` and IOMMUFD state. Those fields show why VFIO belongs at the boundary between IOMMU, device model, and virtualization; they are not reasons to duplicate those subsystems here. The official documentation at `Documentation/driver-api/vfio.rst:35-60` explains that the group, not the individual device, is the isolation unit because interconnects and multifunction devices can reduce isolation.

### 25.6.3 Attaching a group to a domain

The legacy type-I backend provides the clearest one-step view of the boundary. `vfio_iommu_type1_attach_group()` at `drivers/vfio/vfio_iommu_type1.c:2240-2300` locks the VFIO IOMMU, rejects duplicates, allocates VFIO group state, and, for a real IOMMU group, allocates a `struct vfio_domain`. It then calls `iommu_group_for_each_dev()` with `vfio_iommu_domain_alloc()` at lines 2293-2294. That helper at lines 2232-2238 calls `iommu_paging_domain_alloc(dev)` using the first device as the representative and stops the iteration. The backend then calls `iommu_attach_group()` at line 2300.

After attachment, the backend reads the domain geometry, checks reserved regions, and constructs an IOVA bitmap. Those steps are VFIO's own policy; this chapter stops at the domain handoff. The important ownership fact is that the kernel's default DMA domain is replaced for the assigned group by a domain chosen by the consumer. [Chapter 29, section 29.6.3](29-virtualization.md#2963-interaction-with-iommu-and-dma) discusses guest device assignment and virtio-IOMMU interaction from the virtualization side.

### 25.6.4 IOMMUFD as the newer boundary

IOMMUFD is the userspace API for managing I/O address spaces and hardware page tables through file descriptors. `Documentation/userspace-api/iommufd.rst:13-25` defines the capital-letter name as the subsystem and the lowercase name as the file descriptors created through `/dev/iommu`. Its key objects include an I/O address space, a bound device, and a paging hardware page table backed by a `struct iommu_domain`.

That description is enough for this chapter's ownership boundary. The IOMMU core supplies domains and groups; IOMMUFD supplies userspace objects and file descriptors. A kernel can enable one, both, or neither depending on configuration, and the reference build enables neither IOMMUFD nor VFIO.

### 25.6.5 Why assignment is not an ordinary DMA call

VFIO exists because a userspace driver cannot be trusted to call the kernel DMA API for every device access. If userspace could ask the kernel to map one page at a time and then keep the device programming registers directly, the kernel would have no way to enforce that the device stays inside its assigned pages. Instead, the assignment backend establishes a domain for the group, pins the pages that userspace has registered, installs translations in that domain, and hands the device to userspace. The device then uses IOVAs from that controlled address space without further per-transfer kernel calls.

This is the reason `vfio_iommu_type1_attach_group()` performs policy before it returns success. The checks at `drivers/vfio/vfio_iommu_type1.c:2253-2302` reject duplicate groups, allocate the VFIO group record, allocate a domain through the first device, and attach the group. The following checks read `domain->domain->geometry` at lines 2304-2319 and call `iommu_get_group_resv_regions()` to reject conflicting apertures and reserved regions. Only after those checks does the backend copy and resize its IOVA list at lines 2321-2332. Each step preserves the invariant that the assigned device can only reach addresses the backend has approved.

The IOMMU core contributes primitives, not policy. `iommu_paging_domain_alloc()` gives the backend an unmanaged paging domain. `iommu_attach_group()` attaches every device in the group. `iommu_get_group_resv_regions()` exposes firmware constraints. `iommu_map()` and `iommu_unmap()` install and remove translations when userspace requests memory registration. The core does not know which pages userspace should be allowed to pin, and VFIO does not know how a particular vendor driver programs its page tables.

This boundary also explains why the reference configuration matters. A kernel with `CONFIG_VFIO` NOT SET has no VFIO device registration path and no VFIO container backend. A kernel with `CONFIG_IOMMUFD` NOT SET has no `/dev/iommu` userspace API. The IOMMU DMA path described earlier still works for ordinary kernel drivers; the absence of assignment frameworks does not prevent a device driver from calling `dma_map_single()`. Conversely, compiling an assignment framework without IOMMU support would not make direct device access safe.

The same reasoning applies to a paravirtualized IOMMU. Such an IOMMU can expose domains and translations to a guest, but it must fit the same core vocabulary of groups, domains, and attach operations. [Chapter 29, section 29.6.3](29-virtualization.md#2963-interaction-with-iommu-and-dma) consumes that boundary instead of redefining DMA translation from scratch.

### 25.6.6 VFIO PCI DMA-BUF device memory sharing

One consumer boundary inside VFIO PCI is the export of a device's PCI BAR memory as a `dma_buf`, so that another device or a virtual machine can share that memory without copying it through the CPU. `CONFIG_VFIO_PCI_DMABUF` at `drivers/vfio/pci/Kconfig:58-59` is `def_bool y if VFIO_PCI_CORE && PCI_P2PDMA && DMA_SHARED_BUFFER`, and `drivers/vfio/pci/Makefile:5` compiles `vfio_pci_dmabuf.o` when those conditions hold. Because `CONFIG_VFIO` is NOT SET in the reference build, neither `VFIO_PCI_CORE` nor `VFIO_PCI_DMABUF` is enabled there; this is a source-tree capability of the VFIO consumer path, and [22-file-io-and-io-uring.md](22-file-io-and-io-uring.md) shows how other subsystems consume the same DMA-BUF infrastructure from the I/O side.

Userspace requests an export through `VFIO_DEVICE_FEATURE_DMA_BUF`, dispatched at `drivers/vfio/pci/vfio_pci_core.c:1613` to `vfio_pci_core_feature_dma_buf()` at `drivers/vfio/pci/vfio_pci_dmabuf.c:221`. That function first requires `vdev->pci_ops->get_dmabuf_phys` (`:232-233`) and a `VFIO_DEVICE_FEATURE_GET` call (`:235-238`), then validates `region_index` against `VFIO_PCI_ROM_REGION_INDEX` and the claimed PCI iomap (`:250-252`), copies the user-supplied `struct vfio_region_dma_range` array, and checks page alignment and overflow in `validate_dmabuf_input()` (`:259`, `:143-219`). It allocates `struct vfio_pci_dma_buf` at `:12-23` — holding `struct dma_buf *dmabuf`, `struct vfio_pci_core_device *vdev`, `struct list_head dmabufs_elm`, `size`, `struct phys_vec *phys_vec`, `struct p2pdma_provider *provider`, `u32 nr_ranges`, `struct kref kref`, `struct completion comp`, and a `revoked` bit — calls `vdev->pci_ops->get_dmabuf_phys()` to translate the requested ranges into physical vectors (`:277-280`), and creates the `dma_buf` with `dma_buf_export()` at `:297`. The exported `struct dma_buf_ops vfio_pci_dmabuf_ops` at `:102-107` implements `attach`, `map_dma_buf`, `unmap_dma_buf`, and `release`.

`vfio_pci_dma_buf_attach()` at `:25-40` requires `attachment->peer2peer` and `dma_buf_attach_revocable(attachment)`, and rejects an already revoked buffer with `-ENODEV`. `vfio_pci_dma_buf_map()` at `:51-70` asserts the `dma_buf.resv` lock, calls `dma_buf_phys_vec_to_sgt(attachment, priv->provider, priv->phys_vec, priv->nr_ranges, priv->size, dir)` to build a `struct sg_table`, and takes a `kref` on the buffer; `vfio_pci_dma_buf_unmap()` at `:72-82` calls `dma_buf_free_sgt()` and drops that reference through `vfio_pci_dma_buf_done()` at `:42-48`, which completes `priv->comp`. For IOMMUFD, `vfio_pci_dma_buf_iommufd_map()` at `:120-141` (exported with `EXPORT_SYMBOL_FOR_MODULES(..., "iommufd")`) validates that the buffer is not revoked and has exactly one physical range, then returns that `struct phys_vec` so the co-operating driver can map the BAR's MMIO address; the comment at `:109-119` calls this a temporary private interconnect pending negotiated interconnect types.

Revocation is the safety mechanism that lets the VFIO device reclaim its BAR even while mappings exist. `vfio_pci_dma_buf_move()` at `:336-370` runs under the write side of `vdev->memory_lock`, walks `vdev->dmabufs`, and for each active `dmabuf` takes `dma_resv_lock(priv->dmabuf->resv, NULL)`, marks `priv->revoked = true` when revoking, calls `dma_buf_invalidate_mappings()`, waits for in-flight operations with `dma_resv_wait_timeout()` using `DMA_RESV_USAGE_BOOKKEEP`, and drains outstanding mapping references via `kref_put()` and `wait_for_completion(&priv->comp)` before re-arming the kref and completion for a possible un-revoke. `vfio_pci_core.c` invokes that path on reset, config-space, and memory-unlock transitions (for example at `:381`, `:467`, `:1323`, and `:2554`), and `vfio_pci_dma_buf_release()` at `drivers/vfio/pci/vfio_pci_dmabuf.c:84-100` removes the buffer from `vdev->dmabufs` under `memory_lock` and drops the VFIO device registration reference when the last `dma_buf` file reference is released. `vfio_pci_dma_buf_cleanup()` at `:380` is the device-removal counterpart: it calls `vfio_pci_dma_buf_move(vdev, true)` to drain active mappings, then clears `priv->vdev`, puts the registration, and calls `fput(priv->dmabuf->file)` for each remaining buffer. This keeps the shared device memory tied to the lifetime and revocation state of the owning VFIO device.

## 25.7 Interactions with other subsystems

The DMA API is the interface most drivers use. A character or block driver that owns a device node receives a `struct device *` through the paths in [24-char-and-block-drivers.md](24-char-and-block-drivers.md) and uses that pointer for DMA mapping. Storage data structures such as segment boundaries come from [20-block-layer.md](20-block-layer.md). Physical memory concepts such as pages, physical addresses, and NUMA nodes come from [13-physical-memory.md](13-physical-memory.md) and [17-numa-and-memory-policy.md](17-numa-and-memory-policy.md); this chapter uses them only where the IOVA allocator clamps an address.

The device model supplies the object and the binding sequence. Chapter 23 owns `struct device`, the bus `dma_configure` hook, and the removal path; this chapter consumes them to explain when `dev->iommu_group` and `dev->dma_iommu` become valid. MSI and interrupt delivery remain in [10-interrupts-and-exceptions.md](10-interrupts-and-exceptions.md). Interrupt remapping is described here only as an IOMMU capability layered on that path.

Virtualization and userspace assignment are future consumers. [29-virtualization.md](29-virtualization.md) owns virtual machine execution and will link here for virtio-IOMMU interaction. [26-namespaces-and-cgroups.md](26-namespaces-and-cgroups.md) owns isolation primitives that are distinct from I/O address-space isolation. [27-security-and-hardening.md](27-security-and-hardening.md) owns broader hardening policy; IOMMU-based DMA isolation is described here so that those chapters can refer to one authoritative source.

The negative interactions are as important. This chapter does not explain how a driver is matched to a device, how a block request is scheduled, how an interrupt handler is invoked, or how a virtual machine exits to a hypervisor. It does not turn VFIO into a general userspace driver framework and does not describe IOMMUFD's full object graph. Each of those mechanisms has another owning chapter or official documentation.

A useful way to read the handoffs is by object lifetime. `struct device` lives in the driver core and is created by enumeration. `struct iommu_group` is created when the IOMMU driver determines isolation boundaries for that device. `struct iommu_domain` is created for a group or by an explicit consumer, and its lifetime is tied to attachment and ownership. A DMA mapping is created for one buffer and one direction, and its lifetime ends at unmap. These four lifetimes are nested, and confusing them produces use-after-free bugs: an unmapped buffer may still be referenced by a queued device descriptor, a detached domain may still be referenced by a driver's cached pointer, or a group may be released while a consumer still holds a reference.

The device model supplies the ordering that makes this safe. Driver binding establishes `dev->driver`; the bus `dma_configure` hook establishes DMA and IOMMU parameters; the driver's `probe` method runs after those parameters exist. Removal reverses the order: the driver stops submitting work, the bus cleans up DMA configuration, and the IOMMU core detaches domains and releases group state. [24-char-and-block-drivers.md](24-char-and-block-drivers.md) adds the device-node lifetime on top of this sequence, and [30-modules-and-livepatch.md](30-modules-and-livepatch.md) owns the module references that keep callbacks alive.

The memory chapters supply the inputs to translation. Physical pages and NUMA locality affect where buffers are allocated; a DMA mask can make a NUMA-local high address unusable for a particular device, forcing bounce buffering or a lower address. This chapter does not change allocator policy. It consumes the resulting physical address and chooses a DMA address under the device and IOMMU constraints. That is why [13-physical-memory.md](13-physical-memory.md), [17-numa-and-memory-policy.md](17-numa-and-memory-policy.md), and [15-process-address-space.md](15-process-address-space.md) remain the authorities for memory provenance.

The tracing and observability boundary is similarly narrow. DMA debug hooks and IOMMU trace events are useful tools, but [28-tracing-and-observability.md](28-tracing-and-observability.md) owns the tracing infrastructure. This chapter names the hooks only where they appear in the source path, such as `debug_dma_map_single()` in `dma_map_single_attrs()` and the trace calls in `dma_map_phys()` and `iommu_map()`. A reader looking for trace configuration or event format should follow that chapter.

These links keep the book's ownership rule intact. Each mechanism has one place where its structures and control flow are authoritative. Other chapters use its names and rely on the reader to follow the link when the mechanism becomes the subject.

## 25.8 Configuration labels and reference states

| Symbol | State in the reference x86_64 build | Evidence |
| --- | --- | --- |
| `CONFIG_IOMMU_SUPPORT` | enabled by `default y` | `drivers/iommu/Kconfig:14-17`; no literal defconfig line |
| `CONFIG_AMD_IOMMU` | `=y` | `arch/x86/configs/x86_64_defconfig:230` |
| `CONFIG_INTEL_IOMMU` | `=y` | `arch/x86/configs/x86_64_defconfig:231` |
| `CONFIG_INTEL_IOMMU_DEFAULT_ON` | NOT SET | `# CONFIG_INTEL_IOMMU_DEFAULT_ON is not set` at `arch/x86/configs/x86_64_defconfig:232`; Kconfig default at `drivers/iommu/intel/Kconfig:63-69` |
| `CONFIG_IOMMU_API` | enabled by select | definition at `drivers/iommu/Kconfig:7-8`; selected by the AMD and Intel IOMMU drivers |
| `CONFIG_IOMMU_IOVA` | enabled by select | definition at `drivers/iommu/Kconfig:3-4`; selected by the AMD and Intel IOMMU drivers |
| `CONFIG_IOMMU_DMA` | enabled by X86 default | `def_bool ARM64 || X86 || S390` at `drivers/iommu/Kconfig:153-159` |
| `CONFIG_SWIOTLB` | enabled by select | definition at `kernel/dma/Kconfig:85-87`; selected by the AMD and Intel IOMMU drivers |
| `CONFIG_IOMMU_DEFAULT_DMA_LAZY` | absent as an explicit defconfig line; X86 choice default when `IOMMU_API` is enabled | config block `drivers/iommu/Kconfig:122-135` and X86 choice default at `drivers/iommu/Kconfig:95-100`; no literal defconfig line |
| `CONFIG_IOMMU_DEFAULT_DMA_STRICT` | not selected by the X86 choice default | same choice at `drivers/iommu/Kconfig:95-135` |
| `CONFIG_IRQ_REMAP` | `=y` | `arch/x86/configs/x86_64_defconfig:233`; Kconfig entry at `drivers/iommu/Kconfig:202-209` |
| `CONFIG_VFIO` | NOT SET | defaultless at `drivers/vfio/Kconfig:2-14`; absent from defconfig |
| `CONFIG_VFIO_PCI_DMABUF` | NOT SET | `def_bool y if VFIO_PCI_CORE && PCI_P2PDMA && DMA_SHARED_BUFFER` at `drivers/vfio/pci/Kconfig:58-59`; blocked by `CONFIG_VFIO=n` |
| `CONFIG_IOMMUFD` | NOT SET | `default n` at `drivers/iommu/iommufd/Kconfig:6-16` |

The table resolves the practical question of what is active. AMD and Intel DMA translation, the generic IOMMU DMA layer, IOVA allocation, SWIOTLB support, lazy translated DMA, and interrupt remapping are part of the reference build. VFIO and IOMMUFD are not. `CONFIG_INTEL_IOMMU_DEFAULT_ON` is a separate Intel boot-policy option: its not-set state does not remove the compiled Intel IOMMU driver, but it does mean the kernel's automatic default-on policy for detected DMAR hardware is not selected by that option.

Several rows in the table require careful wording because a defconfig file does not always contain a literal line. `CONFIG_IOMMU_SUPPORT` is a menuconfig with `default y`, so saying it is absent from the defconfig would be misleading; the correct statement is enabled by default. The same is true of `CONFIG_IOMMU_DEFAULT_DMA_LAZY` (defined at `drivers/iommu/Kconfig:122-135`): the X86 arm of the choice at `drivers/iommu/Kconfig:95-100` selects it rather than any defconfig line. By contrast, `CONFIG_VFIO` is a defaultless symbol with no defconfig line and no enabled select chain, so NOT SET is the correct state. `CONFIG_IRQ_REMAP` is enabled explicitly by `arch/x86/configs/x86_64_defconfig:233` even though its Kconfig entry has no default. `CONFIG_IOMMUFD` is different again: it has an explicit `default n`, which is equivalent to NOT SET in the reference build.

The selected symbols also deserve precise language. AMD and Intel IOMMU support select `CONFIG_IOMMU_API`, `CONFIG_IOMMU_IOVA`, and `CONFIG_SWIOTLB`; they are enabled because the selected options are built in. The corresponding `select` statements are at `drivers/iommu/amd/Kconfig:5`, `:12-13` and `drivers/iommu/intel/Kconfig:15`, `:20`, `:25`. `CONFIG_IOMMU_DMA` is not selected by those drivers directly. It is a boolean defined true for X86 at `drivers/iommu/Kconfig:153-159`, and it selects DMA operation helpers and the IOVA library. This is why the generic DMA layer can compile direct calls to `iommu_dma_map_phys()` and `iommu_dma_map_sg()` in the reference kernel.

There is a separate policy question behind `CONFIG_INTEL_IOMMU_DEFAULT_ON`. The symbol has a Kconfig default of y, but the reference defconfig explicitly marks it not set. That means the compiled Intel driver does not receive the automatic default-on policy from this option. It does not change the fact that `CONFIG_INTEL_IOMMU = y`, nor does it remove the Intel paging-domain allocator cited earlier. A reader should keep the compiled driver, the boot policy, and the runtime default domain type as three separate facts rather than collapsing them into one.

The X86 default-domain choice is captured in `iommu_dma_strict` at `drivers/iommu/iommu.c:47`, which is initialized from `CONFIG_IOMMU_DEFAULT_DMA_STRICT`. Because the reference X86 choice selects lazy DMA, that initialization is false unless a boot parameter changes the runtime behavior. The kernel command line can still override the compiled default, and individual devices can be affected by driver and firmware constraints. A configuration table describes what is built and what the default is; it does not promise that every boot will make the same runtime choice.

Finally, configurations determine which source paths are meaningful. With `CONFIG_IOMMU_SUPPORT` enabled, the common IOMMU core and its group interfaces are part of the kernel. With both vendor drivers built in, the Intel and AMD paging allocators are real code paths rather than dead alternatives. With `CONFIG_IRQ_REMAP = y`, the remapping providers can be selected at boot and the real declarations in the common header describe the build. With `CONFIG_VFIO` and `CONFIG_IOMMUFD` NOT SET, the userspace assignment sections describe mechanisms that a reader would need to enable and configure separately. This is the practical value of attaching an exact state to every `CONFIG_*` symbol mentioned in the chapter.

Any feature not in the table should not be inferred from this chapter. In particular, no configuration claim is made here about graphics-specific VFIO select chains, posted interrupt configuration, or debugfs exposure, because those features are outside the required scope.

## 25.9 Further reading

- `Documentation/core-api/dma-api.rst` — the canonical DMA API contract, including DMA address semantics and mapping directions.
- `Documentation/arch/x86/iommu.rst` — x86 IOMMU overview and firmware table terminology such as DMAR, DRHD, RMRR, IVRS, and IVHD.
- `Documentation/driver-api/vfio.rst` — VFIO groups, devices, IOMMUs, and userspace assignment.
- `Documentation/userspace-api/iommufd.rst` — IOMMUFD objects and the `/dev/iommu` user API.
- `drivers/iommu/iommu.c`, `drivers/iommu/dma-iommu.c`, `include/linux/iommu.h`, `include/linux/dma-mapping.h`, `include/linux/dma-map-ops.h`, and `arch/x86/kernel/pci-dma.c` — the source anchors used throughout this chapter.

A recommended reading order is to begin with the DMA API document, then follow one streaming mapping through the generic dispatcher and the IOMMU DMA layer. After that, read the domain allocator and group lifecycle together, because neither is intelligible in isolation. The x86 IOMMU document is useful for firmware terminology, while the VFIO and IOMMUFD documents should be read only after the group and domain ownership rules are clear. That order keeps the driver-facing API, the kernel isolation object, and the userspace assignment boundary distinct.
