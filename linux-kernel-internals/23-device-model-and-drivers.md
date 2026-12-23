# Chapter 23: Device model and drivers

This chapter describes the driver model that every x86_64 device in Linux 6.18 is presented through: the kobject hierarchy, its sysfs and uevent interfaces, the bus/device/driver triple, the probe and bind sequence, and the two firmware description paths used on a modern PC. It consumes the sysfs exposure of block devices established by [20-block-layer.md](20-block-layer.md) and produces the canonical driver-model names that [24-char-and-block-drivers.md](24-char-and-block-drivers.md) uses when it registers character and block interfaces. This chapter implements its own material and consumes C7 via [Chapter 18, Virtual filesystem](18-virtual-filesystem.md).

Validated against: Linux 6.18.x (x86_64)

## 23.1 Why this chapter exists

### 23.1.1 The problem the device model solves

A running kernel has to answer a question that hardware never asks directly: given a device that has just appeared, which piece of code knows how to drive it, and where should a user-space tool look to see that relationship? Before the driver model existed, answer fragments were scattered. Each bus kept its own list of devices, each driver kept its own list of supported hardware, and there was no common namespace in which a device, its driver, and its bus could be observed together. The unified device model replaces that fragmentation with a small set of structures that every subsystem embeds. A single `struct device` is the common currency; a single `struct device_driver` describes code that can claim a device; a single `struct bus_type` describes the channel over which the claim is negotiated. Because all three are rooted in a kobject tree, the same hierarchy automatically produces a sysfs directory tree, a lifetime reference-counting scheme, and a stream of uevents.

> **Concept anchor (C7):** At the operating-system level, the file abstraction turns devices and services into named byte streams in a common namespace, so one uniform set of open, read, and control operations can reach them; caching and writeback reconcile memory speed with persistence. The kernel must implement a persistent object model of inodes, dentries, and files with operation tables through which user space reaches kernel objects by pathname. Chapter 18 owns that object graph and the VFS lifecycle; see [Chapter 18, Virtual filesystem](18-virtual-filesystem.md). The device model consumes it at a specific point: sysfs and devtmpfs present each kobject-backed device as a named file, so the sysfs directory tree is a filesystem view of the device hierarchy, and user-space tools discover devices by reading attributes. This chapter explains how devices are represented, bound, and named; it treats the file objects themselves as owned elsewhere and states only the sysfs exposure that makes the model observable.

The gain is not merely cosmetic. Once every device is a kobject, the kernel gets uniform hotplug notification, uniform power-management sequencing, uniform device-resource cleanup, and a uniform way to express ordering constraints between devices through device links. A PCI network controller, a platform GPIO chip, and a virtual block disk are all represented by the same base structures, so the driver core can implement binding, deferral, and unbind once rather than once per bus. The bus-specific code is reduced to answering two questions: does this driver match this device, and what should be done to initialize the device once a driver has claimed it. This chapter explains precisely where those questions are asked and how the generic answers are assembled.

The second reason for the chapter is that the driver model is the boundary between discovery and use. Enumeration code in the PCI subsystem or the ACPI layer creates a `struct device` and registers it. Character and block driver code in chapter 24 receives that device and attaches a `cdev` or a `struct gendisk` to it. The handoff is through names and fields established here. A reader who understands `dev_t`, `dev_name()`, `device_add()`, `struct class`, and the `/sys` hierarchy described below will find chapter 24 a short step; a reader who skips this chapter will meet those names without a model of what they mean.

### 23.1.2 Ownership and the cross-chapter boundary

Ownership in this book is assigned per mechanism. [20-block-layer.md](20-block-layer.md) owns `struct bio`, the request queue, elevator selection, and dispatch; it shows how a block device exposes queue parameters through sysfs, but it deliberately leaves the device-model context of the gendisk to this chapter. This chapter therefore describes how a `struct gendisk` is presented as a `struct device` and placed under the block class, without re-deriving request construction or scheduler behavior. [24-char-and-block-drivers.md](24-char-and-block-drivers.md) owns the major/minor allocation rules, `cdev` registration, and the `struct file_operations` dispatch for device nodes; this chapter stops at the device object and the class that makes a device node possible, and defers the node's `open` and `release` semantics to that chapter.

Several other boundaries matter. [25-iommu-and-dma.md](25-iommu-and-dma.md) owns IOMMU groups and DMA translation; this chapter names the `dma_configure` callback in `struct bus_type` and the `iommu_group` field in `struct device` as hooks that the driver core invokes, but it does not explain how an IOMMU maps addresses. [10-interrupts-and-exceptions.md](10-interrupts-and-exceptions.md) owns interrupt delivery and `request_irq()`; this chapter names `devm_request_irq()` only as an example of a managed resource. [12-synchronization.md](12-synchronization.md) owns mutexes, klists, and the wait queues used by deferred probing; this chapter uses them as already-defined primitives. [06-system-calls-and-entry.md](06-system-calls-and-entry.md) owns the system-call boundary that user-space `udev` events eventually cross; this chapter stops at the netlink broadcast. [28-tracing-and-observability.md](28-tracing-and-observability.md) owns tracing infrastructure and consumes driver-model events as one of its data sources; it is not described here. [30-modules-and-livepatch.md](30-modules-and-livepatch.md) owns module loading and the `THIS_MODULE` reference that appears in registration macros. [18-virtual-filesystem.md](18-virtual-filesystem.md) owns `struct inode` and `struct dentry`, which matter only where devtmpfs and sysfs create files; the file objects themselves are out of scope.

The non-interactions are worth stating explicitly. This chapter does not describe how a bio becomes a request, how a request is merged, or how an elevator is chosen. It does not assign a major number to a disk or install a `cdev`. It does not walk an IOMMU page table, program an interrupt controller, or implement a klist. Keeping these edges explicit is what allows each mechanism to have one authoritative description in the book.

### 23.1.3 Reference build and configuration facts

The source of truth is the Linux 6.18 source tree and the reference configuration is the upstream `arch/x86/configs/x86_64_defconfig`. The configuration facts that shape this chapter are fixed before any control flow is read.

`CONFIG_PCI` is `=y` at `arch/x86/configs/x86_64_defconfig:124`. `CONFIG_PCIEPORTBUS` is `=y` at line 125, and `CONFIG_HOTPLUG_PCI` is `=y` at line 126. PCI is therefore an active enumeration path in the reference build, and PCI hotplug is compiled in. `CONFIG_DEVTMPFS` is `=y` at line 129 and `CONFIG_DEVTMPFS_MOUNT` is `=y` at line 130, so device nodes are materialized automatically. `CONFIG_DEBUG_DEVRES` is `=y` at line 131 even though its Kconfig entry at `drivers/base/Kconfig:141-143` has no default of its own; the explicit defconfig line supplies it. `CONFIG_SYSFS` is enabled by `default y` at `fs/sysfs/Kconfig:2-5` and has no literal defconfig line. `CONFIG_ACPI` is enabled by `default y if X86` at `drivers/acpi/Kconfig:9-16`; again no literal defconfig line is required, and the correct statement is "enabled by X86 default," not "absent."

`CONFIG_OF` is NOT SET. Its entry at `drivers/of/Kconfig:11-17` is defaultless, and no enabled select chain reaches it in the reference build. The x86 select sites are `X86_INTEL_CE` at `arch/x86/Kconfig:661`, which is an X86-32 option, and `OLPC` at `arch/x86/Kconfig:3019`; neither is selected here. Device-tree matching is still a fully implemented driver-core mechanism, and the `of_match_table` field exists unconditionally in `struct device_driver`, but in this build the OF match call compiles to the zero-returning inline stub. `CONFIG_DEBUG_DRIVER` is NOT SET; it is defaultless and depends on `DEBUG_KERNEL` at `drivers/base/Kconfig:130-132`, so the verbose driver-core logging it enables is not part of the reference behavior. There is no generic `CONFIG_HOTPLUG` symbol in 6.18, and device hotplug in this chapter is never attributed to one.

The practical consequence is that ACPI and PCI are the concrete paths to explain. Device tree is presented as an alternative platform description whose matching logic is shared with ACPI through the driver core, not as an active enumeration path on the reference x86_64 build. Both `of_match_table` and `acpi_match_table` are declared at `include/linux/device/driver.h:106-107` without any conditional guard, which is why a driver can carry both tables in one source file and let the running firmware decide which one matches.

## 23.2 Key data structures

### 23.2.1 struct kobject

The base object of the model is `struct kobject`, declared at `include/linux/kobject.h:64`. It is deliberately small. `name` is the object's name within its parent directory; `entry` links it into its kset's list; `parent` gives the tree edge; `kset` gives the set that owns event policy; `ktype` points to a `struct kobj_type` describing release and default attributes; `sd` is the `struct kernfs_node` that represents the object in sysfs; and `kref` is the reference count that controls lifetime. The five bit fields `state_initialized`, `state_in_sysfs`, `state_add_uevent_sent`, `state_remove_uevent_sent`, and `uevent_suppress` record where the object is in its lifecycle. `kobject_get()` and `kobject_put()` are thin wrappers around the refcount; `kobject_name()` returns the name. The `kobj_to_dev()` macro at `include/linux/device.h:721` recovers the containing `struct device` from an embedded kobject with `container_of_const`, which is the pattern used everywhere in the driver core.

The kobject is not a standalone device. It is embedded: a `struct device` begins with one, a `struct kset` embeds one, and a `struct gendisk` exposes one for its `queue/` directory. That embedding is the reason the hierarchy is uniform. The `struct kobj_type` at `include/linux/kobject.h:116` carries `release`, `sysfs_ops`, `default_groups`, and two namespace callbacks. A concrete example is the device ktype, `device_ktype` at `drivers/base/core.c:2591`, whose release path eventually frees the `struct device`. The driver ktype and bus ktype are `driver_ktype` at `drivers/base/bus.c:142` and `bus_ktype` at `drivers/base/bus.c:216`.

### 23.2.2 struct kset and uevent operations

A `struct kset` at `include/linux/kobject.h:168` groups kobjects that share event policy. Its `list` and `list_lock` hold and protect members; its embedded `kobj` makes the set itself a node in the hierarchy; and `uevent_ops`, a `struct kset_uevent_ops`, supplies three callbacks: `filter` decides whether an event is emitted, `name` supplies the subsystem string placed in the event environment, and `uevent` adds subsystem-specific variables. The `struct kobj_uevent_env` at `include/linux/kobject.h:125` is the transport: an `envp` array, an `envp_idx` cursor, and a fixed `buf` with a `buflen` cursor. `to_kset()` at `include/linux/kobject.h:181` is the inverse of the embedded-kobject pattern.

Global ksets anchor the tree. `devices_kset` is defined at `drivers/base/core.c:2990`; `bus_kset`, `system_kset`, and `class_kset` are defined at `drivers/base/bus.c:29`, `drivers/base/bus.c:26`, and `drivers/base/class.c:24`. `bus_register()` places each registered bus's kobject under `bus_kset`, and `class_register()` places each class under `class_kset`. The result is a tree whose top-level sysfs directories are `/sys/devices`, `/sys/bus`, `/sys/class`, `/sys/block`, and `/sys/kernel`, with real device objects living under `/sys/devices` and the other directories mostly holding links and attributes.

### 23.2.3 struct device

`struct device` is declared at `include/linux/device.h:582`. Its first member is the embedded `struct kobject kobj`, so every device is a kobject. `parent` gives the hierarchy edge used for power ordering and for the physical device tree. The `p` pointer is the driver-core-private `struct device_private`. `init_name` holds a statically assigned name until `device_add()` transfers it into the kobject; `type` points to a `struct device_type`. `bus` names the bus the device is on, and `driver` is set once a driver has claimed it. `platform_data` is opaque data from the board or firmware description, while `driver_data` is set and read with `dev_set_drvdata()` and `dev_get_drvdata()`. `mutex` serializes calls into the bound driver.

The middle of the structure describes resources and policy. `links` is a `struct dev_links_info` holding supplier and consumer links used to order probes. `power` is `struct dev_pm_info`. The DMA fields `dma_mask`, `coherent_dma_mask`, `bus_dma_limit`, `dma_range_map`, and `dma_parms` describe what the device can address; `iommu_group` and `iommu` carry the IOMMU-side state that [25-iommu-and-dma.md](25-iommu-and-dma.md) owns. `of_node` is the associated `struct device_node`, and `fwnode` is the generic `struct fwnode_handle` that may point either to a device-tree node or to an ACPI companion. `devt` is the device number that creates the sysfs `dev` attribute and the devtmpfs node; `dev_bus_name()` at `include/linux/device.h:757` returns the bus name or, failing that, the class name.

`devres_lock` and `devres_head` are the managed-resource list described in section 23.10. `class` points to the `struct class` the device belongs to; `groups` are extra default attribute groups; `release` is the callback that frees the device after the last reference goes away. The bit fields at the end include `offline`, `state_synced`, `can_match`, and `removable`. `dev_name()` at `include/linux/device.h:741` is the accessor that uses `init_name` before the kobject exists and the kobject name afterward, which is why direct reads of `kobj.name` in driver code are discouraged.

### 23.2.4 struct device_driver

`struct device_driver` is declared at `include/linux/device/driver.h:96`. `name` is the key used both for sysfs and for duplicate detection. `bus` points to the `struct bus_type` the driver belongs to. `owner` and `mod_name` carry module ownership. `suppress_bind_attrs` controls whether the `bind` and `unbind` sysfs files are created, and `probe_type` is an `enum probe_type` with values `PROBE_DEFAULT_STRATEGY`, `PROBE_PREFER_ASYNCHRONOUS`, and `PROBE_FORCE_SYNCHRONOUS` declared at `include/linux/device/driver.h:45`.

The two firmware tables are the bridge from firmware description to driver code. `of_match_table` at line 106 is a pointer to a `struct of_device_id` array; `acpi_match_table` at line 107 is a pointer to a `struct acpi_device_id` array. Both are unconditional in the structure definition. The behavioral callbacks are `probe`, `sync_state`, `remove`, `shutdown`, `suspend`, and `resume`. `groups` are attributes created when the driver registers; `dev_groups` are attributes created on each device that binds to it; `pm` is the `struct dev_pm_ops` table; `coredump` supplies a callback for the write-only sysfs trigger. Finally `p` is the driver-core-private `struct driver_private`. `driver_find()` locates a registered driver by name and bus, and `driver_for_each_device()` iterates the devices it has bound.

### 23.2.5 struct bus_type

`struct bus_type` is declared at `include/linux/device/bus.h:78`. `name` is the sysfs directory name; `dev_name` supplies automatic numbering for devices that do not set their own name. The three attribute-group pointers `bus_groups`, `dev_groups`, and `drv_groups` are applied to the bus directory, to each device on the bus, and to each driver on the bus. The method that matters most for binding is `match`, with signature `int (*match)(struct device *dev, const struct device_driver *drv)`. A bus returns zero for no match, a positive value for a match, and `-EPROBE_DEFER` when the decision cannot yet be made. `uevent` lets a bus add variables such as a modalias. `probe`, `sync_state`, `remove`, and `shutdown` are bus-level overrides that take precedence over the driver's own callbacks; `call_driver_probe()` at `drivers/base/dd.c:574` shows the precedence. `need_parent_lock` asks the core to hold the parent's lock while binding, which is required for USB interfaces. `dma_configure` and `dma_cleanup` are the hooks used by `really_probe()` to set up and tear down DMA parameters. `num_vf` and `irq_get_affinity` serve SR-IOV and interrupt affinity. The `pm` pointer is the bus-level power-management table.

The generic helper `driver_match_device()` at `drivers/base/base.h:166` is two lines: it calls `drv->bus->match` when present and returns 1 otherwise. That default of "match everything" is why a bus with no match method still works, provided the driver's own probe rejects incompatible hardware. `bus_for_each_dev()` at `drivers/base/bus.c:356` and `bus_find_device()` are the iterators used by the attach paths.

### 23.2.6 Driver-core private structures

The public structures deliberately hide their bookkeeping. `struct subsys_private` at `drivers/base/base.h:42` backs both a bus and a class. It contains the `struct kset subsys`, the `devices_kset` and `drivers_kset` children, the `interfaces` list, the `mutex`, the `klist_devices` and `klist_drivers` lists, the `bus_notifier`, and the `drivers_autoprobe` bit. `bus_to_subsys()` recovers it from a `struct bus_type` pointer. `struct driver_private` at `drivers/base/base.h:79` holds the driver's `kobj`, its `klist_devices`, its `knode_bus`, the module kobject pointer, and a back pointer to the driver. `struct device_private` at `drivers/base/base.h:109` holds `klist_children`, `knode_parent`, `knode_driver`, `knode_bus`, `knode_class`, the `deferred_probe` list entry, `async_driver`, `deferred_probe_reason`, the back pointer, and the `dead` bit. The comment above it states the rule plainly: nothing outside the driver core should touch these fields.

These private structures explain the sysfs layout. When a bus registers, `bus_register()` at `drivers/base/bus.c:856` creates a kset for the bus and two child ksets named `devices` and `drivers`. When a device is added, `bus_add_device()` at `drivers/base/bus.c:477` creates a symlink from the bus's `devices` kset to the real device object and a `subsystem` symlink back. When a driver is added, `bus_add_driver()` at `drivers/base/bus.c:647` places the driver's kobject in the bus's `drivers` kset. Sysfs therefore shows links in `/sys/bus/<bus>/devices` and `/sys/bus/<bus>/drivers`, while the authoritative objects live under `/sys/devices`.

### 23.2.7 PCI structures

`struct pci_driver` at `include/linux/pci.h:972` embeds a `struct device_driver` as its `driver` member. Its `name`, `id_table`, `probe`, `remove`, `suspend`, `resume`, `shutdown`, `sriov_configure`, `err_handler`, `groups`, and `dev_groups` are the PCI-specific surface; `to_pci_driver()` at `include/linux/pci.h:991` recovers the outer structure from the embedded driver. The `probe` callback takes a `struct pci_dev` and a `struct pci_device_id`, which is how the matched table entry is delivered to the driver. `struct pci_dev` at `include/linux/pci.h:338` embeds a `struct device` as `dev`; `to_pci_dev()` recovers it from the base object. `struct pci_device_id` at `include/linux/mod_devicetable.h:44` is the vendor/device/subvendor/subdevice tuple with class masks and a `driver_data` word.

`pci_register_driver()` is a macro at `include/linux/pci.h:1619` that expands to `__pci_register_driver()` with `THIS_MODULE` and `KBUILD_MODNAME`. The implementation at `drivers/pci/pci-driver.c:1431` copies the PCI name and groups into the embedded `struct device_driver`, sets `drv->driver.bus` to `&pci_bus_type`, initializes the dynamic-id list, and calls `driver_register()`. That is the entire bridge between a PCI driver and the generic driver core.

### 23.2.8 Platform structures

`struct platform_driver` at `include/linux/platform_device.h:236` embeds a `struct device_driver` as `driver` and adds `probe`, `remove`, `shutdown`, `suspend`, `resume`, an `id_table`, `prevent_deferred_probe`, and `driver_managed_dma`. `struct platform_device` at `include/linux/platform_device.h:23` embeds a `struct device` and carries a `name`, an `id`, resources, and an `id_entry` that records the matched table entry. `struct platform_device_id` at `include/linux/mod_devicetable.h:607` is a name plus `driver_data`. `platform_driver_register()` at `include/linux/platform_device.h:261` is a macro that supplies `THIS_MODULE` to `__platform_driver_register()`. `platform_driver_probe()` is a separate macro for drivers whose probe code lives in `__init`; its support code cannot be called again after initialization.

### 23.2.9 Match tables and firmware identifiers

`struct of_device_id` at `include/linux/mod_devicetable.h:282` carries a compatible string, a type and name, a `struct of_device_id` match-table flags word, and `data`. `struct acpi_device_id` at `include/linux/mod_devicetable.h:217` carries an `id` string and `driver_data`. These are the two tables that appear in `struct device_driver`. The table entry found during matching is what `acpi_device_get_match_data()` and its OF counterpart retrieve, allowing one driver to distinguish several hardware revisions without a second lookup.

It is important to be precise about compilation. `of_driver_match_device()` at `include/linux/of_device.h:20` calls `of_match_device()` when `CONFIG_OF` is enabled and returns 0 from the stub at `include/linux/of_device.h:45` when it is not. `acpi_driver_match_device()` is declared at `include/linux/acpi.h:727` with a real implementation in `drivers/acpi/bus.c`, and the false-returning stub at `include/linux/acpi.h:961` is used only in builds without CONFIG_ACPI. With the reference configuration, the ACPI branch is live and the OF branch is a compiled-in no-op. The fields themselves are present in both cases.

### 23.2.10 Structure relationship diagram

The figure below places the four public structures and their private partners in one view. The embedding relationships are literal: a `struct device` starts with a `struct kobject`, a `struct device_driver` is itself embedded in a bus-specific driver, and a `struct bus_type` is backed by a `struct subsys_private` holding two ksets.

```mermaid
flowchart TB
    subgraph CORE["driver core"]
        KO["struct kobject<br/>name, parent, kset, ktype, sd, kref"]
        KS["struct kset<br/>list, kobj, uevent_ops"]
        DEV["struct device<br/>kobj, parent, bus, driver, devt, of_node, fwnode"]
        DRV["struct device_driver<br/>name, bus, probe, of_match_table, acpi_match_table"]
        BUS["struct bus_type<br/>name, match, probe, groups, dma_configure"]
    end
    subgraph PRIV["driver-core private"]
        SP["struct subsys_private<br/>subsys kset, devices_kset, drivers_kset"]
        DP["struct device_private<br/>klist_children, knode_*"]
        RP["struct driver_private<br/>kobj, klist_devices"]
    end
    KO -->|embedded first| DEV
    KO -->|embedded| KS
    KO -->|embedded| RP
    KS -->|backs| SP
    BUS --> SP
    DEV --> DP
    DRV --> RP
    DEV -->|bus pointer| BUS
    DRV -->|bus pointer| BUS
    DEV -->|driver pointer, set on bind| DRV
```

### 23.2.11 Device types and device links

Two further fields of `struct device` deserve attention because they shape probe behavior. `type` points to a `struct device_type`, declared at `include/linux/device.h:88`, which carries a `name`, a set of `groups`, a `uevent` callback, a `devnode` callback, a `release` callback, and a `pm` table. A device type refines the behavior of a class without changing the bus: it can add uevent variables, choose node permissions, and supply a release path. The type is consulted by `dev_name()` through the kobject name and by the sysfs attribute machinery through its groups. It is a small structure, but it is the reason a block partition and a block disk can share a class while exposing different attributes.

`links` is a `struct dev_links_info` at `include/linux/device.h:392`, containing `suppliers`, `consumers`, and `defer_sync` lists plus a `status` field of type `enum dl_dev_state`. The individual link is `struct device_link` at `include/linux/device.h:707`, which holds pointers to the `supplier` and `consumer`, list nodes for both ends, an embedded `link_dev` used to expose link details in sysfs, a `status`, `flags`, a runtime-PM refcount, a `kref`, and a `rm_work` item. `device_link_add()` at `drivers/base/core.c:727` is the constructor. Its kerneldoc is explicit about the contract: the supplier must already be registered, the consumer need not be; a managed link hands its lifetime to the driver core; `DL_FLAG_AUTOREMOVE_CONSUMER` and `DL_FLAG_AUTOREMOVE_SUPPLIER` decide when it may be deleted; and `DL_FLAG_AUTOPROBE_CONSUMER` asks the core to retry the consumer's driver after the supplier binds. A side effect of link creation is that the consumer and everything depending on it are moved to the ends of `dpm_list` and the `devices_kset` list, which is how probe and suspend ordering are expressed structurally rather than by ad-hoc delays.

The link machinery is what makes `-EPROBE_DEFER` tractable. `really_probe()` calls `device_links_check_suppliers()` before doing any work; if a required supplier has no driver yet, the device is deferred rather than failed. Once the supplier binds, `driver_bound()` calls `device_links_driver_bound()` to update the link state, and a consumer marked for autoprobe can be retried. `fw_devlink_link_device()` at `drivers/base/core.c:3686` creates these links from firmware descriptions during `device_add()`, before `bus_probe_device()` runs, so that firmware-declared ordering is in place by the time the first driver is tried. This is the mechanism behind the comment in `device_add()` that consumers must be linked before the driver binds and `sync_state` runs. Chapter 20's block devices are consumers in this sense: a disk on a controller must not be probed before the controller's driver is ready.

## 23.3 Building the hierarchy: kobjects, ksets, and sysfs

### 23.3.1 kobject lifecycle

`kobject_init()` at `lib/kobject.c:333` sets the reference count to one, initializes the entry list node, and sets `state_initialized`. It does not touch sysfs. `kobject_add()` at `lib/kobject.c:410` places the object under a parent, creates the kernfs node, and marks `state_in_sysfs`. `kobject_init_and_add()` at `lib/kobject.c:448` is the common combination. `kobject_del()` removes the sysfs node; `kobject_put()` drops the reference and, when it reaches zero, calls the `release` callback from the ktype. The two-phase design matters for error handling: a subsystem can initialize an object, take additional references, and only then expose it, so that a failed intermediate step does not leave a half-visible sysfs entry.

`device_initialize()` at `drivers/base/core.c:3156` applies this pattern to devices. It initializes the embedded kobject with `device_ktype`, sets up the `struct device_private`, initializes the mutex, the devres list, and the power-management fields, and leaves the object unregistered. `device_register()` at `drivers/base/core.c:3768` is the convenience wrapper that calls `device_initialize()` and then `device_add()`. The kerneldoc above it warns that callers must never free the device directly after an error; they must use `put_device()`, because the initialized reference belongs to the caller until `device_add()` succeeds.

### 23.3.2 sysfs directory and attribute creation

`kobject_add()` creates a directory through kernfs, and the `sd` field points at the resulting `struct kernfs_node`. Default attributes come from the `default_groups` member of the ktype. `struct kobj_attribute` at `include/linux/kobject.h:139` is the simplest attribute form, with `show` and `store` callbacks. Bus, driver, and device attributes have their own types: `struct bus_attribute` at `include/linux/device/bus.h:116`, `struct driver_attribute` at `include/linux/device/driver.h:135`, and the device attribute type used by `device_create_file()`. The macros `BUS_ATTR_RO`, `DRIVER_ATTR_RW`, and their siblings generate the descriptors with the correct naming convention.

`bus_register()` at `drivers/base/bus.c:856` is a concrete example of the whole flow. It allocates a `struct subsys_private`, names the subsys kobject after the bus, sets its kset to `bus_kset` and its ktype to `bus_ktype`, enables `drivers_autoprobe`, and calls `kset_register()` at `lib/kobject.c:857`. It then creates the `uevent` attribute, the `devices` and `drivers` child ksets, the `probe` and `autoprobe` files through `add_probe_files()`, and the bus-level attribute groups. Only after all of that does it log success. Each failure step has a matching unwind label, which is the standard driver-core style: every exported resource is removed in reverse order. `bus_unregister()` at `drivers/base/bus.c:943` performs the mirror image.

`device_add()` at `drivers/base/core.c:3571` builds the device side. It takes a reference, allocates `struct device_private` if needed, transfers `init_name` into the kobject with `dev_set_name()`, or uses `bus->dev_name` plus `dev->id` when the bus supplies automatic naming. It resolves the parent through `get_device_parent()`, sets the kobject's parent, and calls `kobject_add()`. It then creates the `uevent` attribute, class symlinks, and device attributes, calls `bus_add_device()`, adds power-management sysfs entries, and, when `MAJOR(dev->devt)` is nonzero, creates the `dev` attribute and calls `devtmpfs_create_node()`. The ordering is deliberate: the uevent at line 3670 is emitted only after the sysfs representation is complete, and `bus_probe_device()` is called at line 3689 only after the device is fully visible and its firmware links are established.

### 23.3.3 Classes and devtmpfs

A `struct class` at `include/linux/device/class.h:50` groups devices by function rather than by connection. It carries `name`, `class_groups`, `dev_groups`, `dev_uevent`, `devnode`, `class_release`, `dev_release`, and a `pm` table. `class_register()` at `drivers/base/class.c:178` places the class kobject under `class_kset` and creates the class directories. A device joins a class by setting its `class` pointer before `device_add()`; the tail of `device_add()` then links the device into the class's `klist_devices` and notifies class interfaces through their `add_dev` callbacks.

The block class is a concrete instance. `block_class` at `block/genhd.c:1323` has the name `block` and a `dev_uevent` callback that adds `DISKSEQ`. In `__add_disk()` at `block/genhd.c:431`, the kernel obtains the device with `disk_to_dev()`, sets its parent, groups, name, and `devt`, suppresses uevents, and calls `device_add()`. It then creates a link in the legacy `/sys/block` directory, whose kobject `block_depr` is created at `block/genhd.c:1007`. This is the precise sense in which this chapter consumes the sysfs exposure of block devices from chapter 20: the queue attributes and elevator selection live there, while the device object, its class, and its place in the hierarchy are established here.

With `CONFIG_DEVTMPFS = y` and `CONFIG_DEVTMPFS_MOUNT = y`, `devtmpfs_init()` at `drivers/base/devtmpfs.c:475` creates an early tmpfs-like filesystem and `devtmpfs_mount()` at `drivers/base/devtmpfs.c:361` mounts it on `/dev`. `devtmpfs_create_node()` at `drivers/base/devtmpfs.c:129` is invoked from `device_add()` for devices with a major number. The `devnode` callback of a class supplies the permissions and ownership. This is why a device node can appear before user-space device management starts; the class and device model provide the information, and devtmpfs materializes it.

### 23.3.4 Naming and identity

A device has several names, and confusing them is a common source of driver bugs. `init_name` is the name a bus driver assigned before registration; `device_add()` at line 3596 passes it to `dev_set_name()` and then clears it. If no initial name exists, `device_add()` falls back to `bus->dev_name` plus the device's `id`, which is how a bus can number anonymous children automatically. After registration the name lives in the kobject, and `dev_name()` at `include/linux/device.h:741` returns it. `kobject_get_path()` at `lib/kobject.c:152` walks the parent chain to build the full `DEVPATH` used in uevents; that string is not the same as the `name` field, which is only one path component.

The `devt` field is a different identity. It is a `dev_t` combining major and minor, and it is what the `dev` sysfs attribute and devtmpfs use to create a node. `struct device` may be registered without a `devt`; many buses do, and no device node appears for them. `dev_set_drvdata()` and `dev_get_drvdata()` store a driver-private pointer in `driver_data` without touching any of these names. The rule that follows from the layout is simple: firmware and bus code set the name, the driver core owns the kobject and the path, and the driver owns `driver_data`. A driver that changes its device's name through sysfs is actually renaming the kobject through `kobject_rename()`, which is why the operation is restricted and visible as a separate event.

## 23.4 Registering a bus

A bus must be registered before any device or driver can be added to it. `bus_register()` at `drivers/base/bus.c:856` allocates the private state and constructs the sysfs skeleton described above. It sets `priv->drivers_autoprobe = 1`, which is the default that makes binding automatic in both directions. The `autoprobe_show` and `autoprobe_store` functions at `drivers/base/bus.c:279` and `drivers/base/bus.c:292` implement the `drivers_autoprobe` sysfs file, so an administrator can disable automatic binding and use explicit `bind` and `unbind` files instead.

The bus object also owns the notifier chain in `bus_notifier`. `bus_notify()` is called at several points in the bind sequence: `BUS_NOTIFY_ADD_DEVICE` in `device_add()`, `BUS_NOTIFY_BIND_DRIVER` in `driver_sysfs_add()`, `BUS_NOTIFY_BOUND_DRIVER` in `driver_bound()`, and `BUS_NOTIFY_DRIVER_NOT_BOUND` on failure. Subsystems such as power management and tracing register notifiers to observe these transitions; [28-tracing-and-observability.md](28-tracing-and-observability.md) consumes them as events.

PCI and the platform bus are registered at init time. `pci_bus_type` supplies `pci_bus_match` as its `match` method and `pci_device_probe` as its `probe` method. The platform bus supplies `platform_match` and `platform_probe`. The rest of the driver core never needs to know which bus it is mediating; it calls the function pointers.

### 23.4.1 Manual binding and autoprobe control

Automatic binding is the default but not a requirement. `bus_for_each_drv()` at `drivers/base/bus.c:448` walks the driver side of a bus and is the counterpart of `bus_for_each_dev()`. The `bind` and `unbind` files created by `add_bind_files()` in `bus_add_driver()` let user space force a specific pairing; they are omitted when `suppress_bind_attrs` is set. `device_bind_driver()` in `drivers/base/dd.c` is the manual entry point: it checks that the device is unbound, sets the driver, creates the sysfs links, and calls `driver_bound()` without running the driver's probe, because the caller asserts the device is already in a usable state. That distinction matters when reading a bind trace: a manual bind does not execute `call_driver_probe()`.

`driver_set_override()` at `include/linux/device/driver.h:154` implements the `driver_override` attribute found on many devices. When set, it makes `platform_match()` at `drivers/base/platform.c:1341` and the PCI match path ignore all tables and consider only the named driver. It is the mechanism a user space tool uses to move a device to a different driver for testing. `bus_rescan_devices()` re-runs the device-driven attach across a bus after such a change. The `drivers_autoprobe` file at `drivers/base/bus.c:610` is the coarse switch: writing zero prevents both `bus_add_driver()` from calling `driver_attach()` and `bus_probe_device()` from calling `device_initial_probe()`, leaving only manual binds. These controls are deliberately sysfs-visible: binding is an observable part of the device model, not a private decision inside a driver.

## 23.5 Registering a device

`device_add()` at `drivers/base/core.c:3571` is the center of device registration. After the kobject and sysfs entries are created, the sequence continues as follows. `bus_add_device()` at `drivers/base/bus.c:477` adds the bus `dev_groups`, creates the symlink from the bus's devices kset, creates the `subsystem` back-link, and inserts the device's `knode_bus` into the bus's `klist_devices`. `dpm_sysfs_add()` and `device_pm_add()` set up power management. If the device has a `devt`, the `dev` attribute and sysfs device entry are created and devtmpfs is asked for a node. `bus_notify()` announces the addition, and `kobject_uevent()` with `KOBJ_ADD` broadcasts it. Firmware device links are established at lines 3684-3687, before `bus_probe_device()` walks the driver list.

`bus_probe_device()` at `drivers/base/bus.c:528` checks `drivers_autoprobe` and calls `device_initial_probe()` when it is set. It then walks the bus interfaces and calls their `add_dev` callbacks. `device_initial_probe()` at `drivers/base/dd.c:1078` is `__device_attach(dev, true)`, where the true argument selects the initial-probe path; `device_attach()` at `drivers/base/dd.c:1072` is the same walker with false and is used for manual attachment. Both iterate the bus's drivers and call `__device_attach_driver()` at `drivers/base/dd.c:922` for each.

The device-driven path answers the question "which driver wants this device?" It calls `driver_match_device()`, and only a positive match leads to `driver_probe_device()`. A zero match moves to the next driver. A `-EPROBE_DEFER` from the match marks the device as matchable and adds it to the deferred list, then stops trying other drivers because the decision may become possible later. A negative match error is logged and skipped. The path deliberately ignores a driver's probe failure so that a later driver still gets a chance; that is the difference between `__device_attach_driver()` and the driver-driven path.

## 23.6 Registering a driver

`driver_register()` at `drivers/base/driver.c:225` is short because it delegates. It first checks that `bus_is_registered(drv->bus)` is true, returning `-EINVAL` otherwise. It warns if both the bus and the driver define `probe`, `remove`, or `shutdown`; the intended division of labor is that the bus owns generic setup and the driver owns device-specific work. It calls `driver_find()` to reject a duplicate name on the same bus with `-EBUSY`. It then calls `bus_add_driver()`, adds the driver's own attribute groups, emits `KOBJ_ADD` on the driver's kobject, and extends the deferred-probe timeout.

`bus_add_driver()` at `drivers/base/bus.c:647` does the substantive work. It allocates `struct driver_private`, initializes `klist_devices`, sets `drv->p`, attaches the driver's kobject to `sp->drivers_kset`, and calls `kobject_init_and_add()` with `driver_ktype` and the driver name. It inserts `priv->knode_bus` into the bus's `klist_drivers`. When `drivers_autoprobe` is set, it calls `driver_attach()` at `drivers/base/bus.c`-resident logic in `drivers/base/dd.c:1232`; the resulting walk calls `__driver_attach()` at `drivers/base/dd.c:1157` for every device on the bus. It then creates the module links, the `uevent` attribute, the bus's driver groups, and, unless `suppress_bind_attrs` is set, the `bind` and `unbind` files.

The driver-driven path answers "which devices does this driver want?" `__driver_attach()` calls `driver_match_device()`, skips non-matches, and on a positive match either schedules an asynchronous probe or calls `driver_probe_device()` under the device lock. Unlike the device-driven path, it always returns zero from the iterator so that one rejected device does not stop the walk. Async probing is chosen by `driver_allows_async_probing()`, which consults `probe_type` and the `driver_async_probe` command-line option; the helper `__driver_attach_async_helper()` at `drivers/base/dd.c:1140` acquires the lock, clears `async_driver`, and calls `driver_probe_device()`.

## 23.7 Matching and the binding diagram

A match is a three-way decision. The device knows its bus, the driver knows its bus, and the bus supplies the `match` method. `driver_match_device()` at `drivers/base/base.h:166` is the generic entry point. For PCI, `pci_bus_match()` at `drivers/pci/pci-driver.c:1502` checks whether binding is disallowed, converts the base objects with `to_pci_dev()` and `to_pci_driver()`, and calls `pci_match_device()`. For platform devices, `platform_match()` at `drivers/base/platform.c:1335` follows an ordered sequence: `driver_override` first, then an OF-style match, then an ACPI-style match, then the `id_table`, and finally a name comparison. Because `CONFIG_OF` is NOT SET in the reference build, the OF call returns zero; the ACPI call and the name table are the live branches.

The diagram below shows the three objects, the two iterators, and the point at which a positive match becomes a bound pair. Both iterators converge on `driver_probe_device()`, which is the single gate into the probe sequence.

```mermaid
flowchart TB
    subgraph OBJ["registered objects"]
        B["struct bus_type<br/>match, probe, groups"]
        D["struct device<br/>kobj under /sys/devices"]
        V["struct device_driver<br/>kobj under /sys/bus/.../drivers"]
    end
    B -->|"bus_register(): devices/ and drivers/ ksets"| REG["bus kset in sysfs"]
    D -->|"device_add() → bus_add_device()"| REG
    V -->|"driver_register() → bus_add_driver()"| REG
    D -->|"new device: bus_probe_device() → device_initial_probe()"| DA["__device_attach_driver()"]
    V -->|"new driver: driver_attach() → __driver_attach()"| DR["__driver_attach()"]
    DA -->|"driver_match_device() → bus->match"| M{"match result"}
    DR -->|"driver_match_device() → bus->match"| M
    M -->|"0: no match"| NEXT["try next driver / device"]
    M -->|"-EPROBE_DEFER"| DEF["driver_deferred_probe_add()"]
    M -->|">0: match"| PROBE["driver_probe_device()"]
    PROBE --> RB["really_probe()"]
    RB -->|"success"| BOUND["driver_bound(): dev->driver set<br/>KOBJ_BIND uevent"]
    RB -->|"-EPROBE_DEFER"| DEF
```

## 23.8 The probe sequence

### 23.8.1 From match to really_probe

`driver_probe_device()` at `drivers/base/dd.c:825` is the common entry point. It increments the global probe count, calls `__driver_probe_device()`, and handles `-EPROBE_DEFER` by adding the device to the deferred list and possibly re-triggering the list. It returns positive inverted errors for probe failures, so callers can distinguish a rejected match from a real error. `__driver_probe_device()` at `drivers/base/dd.c:780` rejects devices that are dead, unregistered, or already bound; sets `can_match`; resumes suppliers and the parent through runtime PM; and calls `really_probe()` or `really_probe_debug()` depending on `initcall_debug`.

`really_probe()` at `drivers/base/dd.c:605` is the heart of the sequence. It first honors `defer_all_probes` and checks supplier links with `device_links_check_suppliers()`. It refuses to probe a device that already has devres entries, which would indicate a previous failed cleanup. It then calls `device_set_driver()`, binds pinctrl state through `pinctrl_bind_pins()`, and invokes `dev->bus->dma_configure` when the bus supplies it. `driver_sysfs_add()` creates the reciprocal `driver` symlink between device and driver kobjects and sends `BUS_NOTIFY_BIND_DRIVER`. If a power domain has an `activate` callback, it runs here.

The actual device-specific work happens in `call_driver_probe()` at `drivers/base/dd.c:574`: it calls `dev->bus->probe` when present and otherwise `drv->probe`. The bus-level method wins, which is why the warning in `driver_register()` matters. The switch in `call_driver_probe()` treats `-EPROBE_DEFER`, `-ENODEV`, and `-ENXIO` as expected outcomes and logs other errors as failures. A successful probe leads to `dev_groups` being added, an optional `state_synced` attribute, pinctrl completion, power-domain sync, and finally `driver_bound()`. On failure, the code unwinds through `driver_sysfs_remove()`, `dma_cleanup()`, and `device_links_no_driver()`.

### 23.8.2 driver_bound and the visible result

`driver_bound()` at `drivers/base/dd.c:399` performs the final steps. It adds the device's `knode_driver` to the driver's `klist_devices`, informs device links with `device_links_driver_bound()`, checks power-management callbacks, removes the device from the deferred list, triggers deferred probing, sends `BUS_NOTIFY_BOUND_DRIVER`, and emits `KOBJ_BIND` through `kobject_uevent()`. At this point `dev->driver` is set, the sysfs `driver` symlink exists, and user space sees a bound device. The `dev` attribute and devtmpfs node are already present from `device_add()`, so a successful probe completes the chain from firmware description to usable device node.

`sync_state` is handled separately. `dev_sync_state()` at `drivers/base/base.h:172` calls the bus callback or the driver callback once all consumers present at `late_initcall` have bound. A device with no consumers is synced at `late_initcall_sync`. This is why `struct device` has a `state_synced` bit and why `really_probe()` creates a `state_synced` sysfs file for devices that implement the callback.

### 23.8.3 Deferred and asynchronous probe

Deferred probing is the mechanism that lets a device wait for a supplier. `-EPROBE_DEFER` can come from a bus match, from `device_links_check_suppliers()`, or from the driver's own probe. `driver_probe_device()` places the device on `deferred_probe_list` via `driver_deferred_probe_add()`, and `driver_deferred_probe_trigger()` schedules a work item that retries the list. The retry path calls `bus_probe_device()` again, closing the loop. The state is visible in sysfs through the deferred-probe attributes, and `wait_for_device_probe()` lets late initcalls block until probing settles. The `deferred_probe_reason` string in `struct device_private` records why a device was deferred, which is what makes the sysfs report useful.

Asynchronous probing is orthogonal. A driver that sets `PROBE_PREFER_ASYNCHRONOUS`, or one selected by the `driver_async_probe` command line, is probed through `async_schedule_dev()` in `__driver_attach()`. The device-driven path records `have_async` in its data so that an initial synchronous pass can defer async-capable drivers to a second pass; that is what the `check_async` and `want_async` fields of `struct device_attach_data` in `__device_attach_driver()` are for. The `probe_type` enum exists because boot-time parallelism was introduced gradually: most drivers remain synchronous until validated otherwise.

### 23.8.4 Unbind and removal

`driver_unregister()` at `drivers/base/driver.c:270` removes attribute groups and calls `bus_remove_driver()`, which detaches the driver from every bound device. `driver_detach()` walks the driver's `klist_devices` and calls `device_release_driver_internal()` for each. The internal routine takes the device lock, calls the bus `remove` method or the driver's `remove`, runs `devres_release_all()` to release managed resources, removes the sysfs links, and clears `dev->driver`. `device_remove()` and `device_del()` at `drivers/base/core.c:3832` handle device-side removal, including `KOBJ_REMOVE` uevents and the removal of class and bus links. The symmetry is important: every resource created on the probe side has a matching release on the detach side, and devres is the mechanism that guarantees it for driver-allocated resources.

### 23.8.5 Probe sequence diagram

The sequence below follows one device from registration through a successful probe and a later unbind. It names the functions in the order they appear in the source, so it can be read alongside `drivers/base/core.c`, `drivers/base/dd.c`, and `drivers/base/bus.c`.

```mermaid
sequenceDiagram
    participant Bus as bus core
    participant Dev as device core
    participant Core as drivers/base/dd.c
    participant Drv as bus driver method
    participant FS as sysfs / udev

    Bus->>Dev: device_add(dev)
    Dev->>FS: kobject_add() + attributes
    Dev->>FS: kobject_uevent(KOBJ_ADD)
    Dev->>Bus: bus_probe_device(dev)
    Bus->>Core: device_initial_probe(dev)
    Core->>Core: __device_attach_driver() → driver_match_device()
    Core->>Core: driver_probe_device() → __driver_probe_device()
    Core->>Core: really_probe(): links, pinctrl, dma_configure
    Core->>FS: driver_sysfs_add(): driver symlink
    Core->>Drv: call_driver_probe(): bus->probe or drv->probe
    Drv-->>Core: 0 on success
    Core->>Core: device_add_groups(drv->dev_groups)
    Core->>Core: driver_bound(): dev->driver = drv
    Core->>FS: kobject_uevent(KOBJ_BIND)
    Note over Core,Drv: -EPROBE_DEFER → driver_deferred_probe_add(), retry later
    Note over Core,Drv: unbind → bus->remove/drv->remove → devres_release_all()
```

### 23.8.6 What a bound device looks like in sysfs

The probe sequence has a visible result that is useful to describe explicitly, because it is what a reader sees when debugging a driver. Before binding, `/sys/devices/.../<dev>` contains the bus-created attributes, the `subsystem` symlink, and any groups supplied by `bus->dev_groups`. `driver_sysfs_add()` at `drivers/base/dd.c:438` adds a symlink named `driver` pointing into `/sys/bus/<bus>/drivers/<driver>` and a reciprocal symlink in the driver directory pointing back to the device. `device_add_groups()` adds `drv->dev_groups`, so a driver can attach attributes that exist only while it is bound. `driver_bound()` then emits `KOBJ_BIND`. A successful probe therefore changes the tree in three places at once: the device gains a `driver` link and driver groups, the driver gains a link to the device, and user space receives an event.

On unbind, `device_release_driver()` and `driver_detach()` reverse each of those changes. `driver_sysfs_remove()` drops both symlinks, `device_remove_file()` removes the optional coredump trigger, `devres_release_all()` releases managed resources, and the bus `remove` or driver `remove` method quiesces the hardware. `device_is_bound()` is the predicate used by the core to decide whether the unbind path is needed. The `bind` and `unbind` sysfs files described in section 23.4.1 drive exactly this path. Keeping the sysfs view in mind prevents a common misreading of probe logs: a `KOBJ_BIND` event is emitted after the tree is complete, not at the moment `drv->probe` returns, because `driver_bound()` also adds groups and updates device links first.

## 23.9 Uevents and user-space visibility

`kobject_uevent()` at `lib/kobject_uevent.c:654` is a one-line wrapper around `kobject_uevent_env()` at `lib/kobject_uevent.c:473` with a null environment extension. The environment function walks up from the kobject until it finds one with a kset, rejects the event when `uevent_suppress` is set or when the kset's `filter` returns zero, and derives the subsystem string from the kset's `uevent_ops->name` or the kset's own kobject name. It allocates a `struct kobj_uevent_env`, obtains the full path with `kobject_get_path()` at `lib/kobject.c:152`, and adds the default keys `ACTION`, `DEVPATH`, and `SUBSYSTEM`. Caller-supplied keys and the kset's `uevent` callback add more; the platform bus uses this to add a `MODALIAS` in `platform_uevent()` at `drivers/base/platform.c:1360`. A `SEQNUM` is attached so user space can detect dropped events.

`kobject_uevent_net_broadcast()` at `lib/kobject_uevent.c:382` delivers the event over a netlink socket to listeners on the `uevent_sock_list`, which is declared at `lib/kobject_uevent.c:44`. This is the channel that `udev` and `systemd-udevd` listen on. `CONFIG_UEVENT_HELPER` is NOT SET in the reference build: it is a defaultless bool at `drivers/base/Kconfig:7-8` with no defconfig line. Had it been enabled, the `uevent_helper` path at line 611 would invoke a user-mode helper directly, but that path is primarily a boot-time fallback and is not the normal mechanism here. The driver core emits `KOBJ_ADD` from `device_add()` and `driver_register()`, `KOBJ_BIND` from `driver_bound()`, and `KOBJ_REMOVE` on device removal, with `KOBJ_CHANGE`, `KOBJ_MOVE`, `KOBJ_ONLINE`, `KOBJ_OFFLINE`, and `KOBJ_UNBIND` available to subsystems. The action names are the `enum kobject_action` values at `include/linux/kobject.h:53`.

Uevents are notifications, not control. The authoritative state is always the sysfs tree and the driver-core data structures; user space reacts to an event by reading sysfs attributes. This is why `device_add()` emits the event only after attributes and links are in place, and why the block layer suppresses disk uevents in `__add_disk()` until the partition table has been scanned. The combination of a stable tree and an event stream is what makes hotplug deterministic: a listener that misses an event can rescan sysfs and reach the same conclusion.

### 23.9.1 Filtering, modalias, and module autoloading

The three kset callbacks are applied in a fixed order. `filter` runs first and can drop an event entirely; `name` supplies the `SUBSYSTEM` string; and `uevent` adds subsystem variables. `kobject_uevent_env()` checks `kobj->uevent_suppress` before the filter, which is why `__add_disk()` can suppress disk events while scanning partitions and then emit a single coherent event later. `zap_modalias_env()` removes the modalias from `KOBJ_UNBIND` events so user space does not try to reload a driver that just released the device. The `SEQNUM` counter is incremented only for events that pass filtering, so a gap in the sequence tells a listener that something was suppressed rather than that the listener was slow.

The `MODALIAS` variable is the bridge to module autoloading. `platform_uevent()` at `drivers/base/platform.c:1360` tries `of_device_uevent_modalias()` and `acpi_device_uevent_modalias()` and falls back to `PLATFORM_MODULE_PREFIX` plus the platform device name. `struct of_device_id` and `struct acpi_device_id` are declared in `include/linux/mod_devicetable.h`, the same header that generates the alias strings embedded in module metadata. When user space receives a `MODALIAS`, it consults the module alias index and loads the matching module, whose registration then drives the device-driven attach path described in section 23.5. This is the complete loop from firmware identity to a bound driver: firmware describes an ID, the bus exports it as a modalias, user space loads the module, and the driver core matches the new driver against the waiting device.

Delivery is by netlink multicast through `kobject_uevent_net_broadcast()`. The `uevent_sock_list` holds one entry per network namespace that has opened a uevent socket; `kobj_ns_ops()` and the ktype's `namespace` callback decide which namespace an event belongs to. With `CONFIG_UEVENT_HELPER` enabled, the fallback at `lib/kobject_uevent.c:611` prepares `HOME` and `PATH`, builds an argument vector with `init_uevent_argv()`, and runs a helper through `call_usermodehelper_setup()` and `call_usermodehelper_exec()`. That path is bounded by `kobj_usermode_filter()` and is intended for early boot, when no netlink listener exists yet. The reference build relies on netlink listeners rather than the helper for ordinary hotplug.

## 23.10 Managed device resources

A probe function that allocates memory, requests an interrupt, maps an MMIO range, and registers a clock must undo all of it on failure and on detach. Doing that by hand is error-prone, so the driver core provides device resources. `struct device` has a `devres_lock` and a `devres_head` list; each allocation is wrapped in a `struct devres_node` carrying a release callback. `devres_add()` at `drivers/base/devres.c:252` inserts the node, and `devres_release_all()` at `drivers/base/devres.c:517` removes and releases every node in reverse order on driver detach. `release_nodes()` at `drivers/base/devres.c:503` calls each release callback and frees the wrapper.

The public helpers are in `include/linux/device/devres.h`. `devm_kmalloc()` at line 48 is the general allocator; `devm_kzalloc()` at line 51 adds `__GFP_ZERO`; `devm_kmalloc_array()` and `devm_kcalloc()` at lines 55 and 64 add overflow checking. `devm_add_action_or_reset()` at line 167 lets a driver register an arbitrary cleanup callback, with a reset action used if registration fails. `devm_request_irq()` at `include/linux/interrupt.h:215` is an example of a subsystem-specific managed wrapper. Groups are supported through `devres_open_group()` at `drivers/base/devres.c:577`, `devres_close_group()`, and `devres_release_group()`, which let a driver roll back a set of allocations atomically.

`CONFIG_DEBUG_DEVRES = y` in the reference build enables `devres_log()` messages that record each allocation and release, which is useful when diagnosing an unbalanced probe path. This is the only place the debug symbol matters for the chapter; it does not change the semantics of the API. The interaction with bind is direct: `really_probe()` refuses to run when `dev->devres_head` is already populated, and detach calls `devres_release_all()` before the device is considered unbound. Managed resources are therefore not a convenience layered on top of the driver model; they are part of its lifecycle contract.

### 23.10.1 Managed resource internals

The wrapper around each managed allocation is `struct devres_node` at `drivers/base/devres.c:19`: an `entry` list node, a `release` callback of type `dr_release_t`, a `name` captured from the release function by the `devres_alloc()` macro, and a `size`. `devres_add()` links the node into `dev->devres_head` under `devres_lock`. `remove_nodes()` detaches a range of nodes into a temporary list under the lock, and `release_nodes()` at `drivers/base/devres.c:503` walks that list in reverse order, calling each release callback and freeing the wrapper. Reverse order is the essential property: a resource acquired later depends on one acquired earlier, so it must be released first.

`devres_log()` at `drivers/base/devres.c:67` calls `trace_devres_log()` and, under `CONFIG_DEBUG_DEVRES`, prints a `DEVRES` line with the operation, node address, name, and size. Because the reference build enables that symbol, a driver can observe ADD, REPLACE, REM, and REL transitions directly, which is why the debug option is included in the defconfig despite having no Kconfig default. `devres_find()` and `devres_get()` let a driver reuse an existing resource rather than allocating a duplicate; `devm_remove_action_nowarn()` and `devm_release_action()` at `drivers/base/devres.c:805` and `drivers/base/devres.c:828` remove or run a previously registered action early. Groups add a two-marker sentinel pair through `devres_open_group()` and `devres_close_group()`, so `devres_release_group()` at `drivers/base/devres.c:707` can unwind a whole phase of probe atomically when one step fails. The `devm_kfree()` helper at `drivers/base/devres.c:1097` removes a single managed allocation before detach. All of these operate on the same list that `really_probe()` checks, so the guard against pre-existing resources remains valid.

## 23.11 PCI as a concrete bus

PCI is the primary enumeration path on the reference x86_64 build. A PCI host bridge is itself discovered by ACPI, and the PCI subsystem creates a `struct pci_dev` for each function it finds. `pci_register_driver()` sets the embedded driver's bus to `&pci_bus_type` through `__pci_register_driver()` at `drivers/pci/pci-driver.c:1431`, and `driver_register()` then performs the generic registration. Matching uses `pci_bus_match()` at `drivers/pci/pci-driver.c:1502`, which calls `pci_match_device()` to search the driver's `id_table`. The matched `struct pci_device_id` is returned and later passed to the driver's probe.

`pci_device_probe()` at `drivers/pci/pci-driver.c:435` is the bus-level `probe` method installed in `pci_bus_type`. It is invoked by `call_driver_probe()` because the bus method takes precedence over the driver's own probe. It converts the base objects, checks `pci_device_can_probe()` for virtual functions, assigns the interrupt through `pci_assign_irq()` and `pcibios_alloc_irq()`, takes a device reference with `pci_dev_get()`, and calls `__pci_device_probe()` at `drivers/pci/pci-driver.c:407`. That helper re-runs the ID lookup and, on a match, calls `pci_call_probe()` with the matched entry. The nested lookup is intentional: the bus match only decided that a driver *could* claim the device, while the probe path re-validates under the device lock before doing work.

`pci_bus_type` also supplies `dma_configure` and `irq_get_affinity`, which `really_probe()` and the interrupt layer call respectively. The `iommu_group` field of `struct device` is populated as part of PCI device setup; [25-iommu-and-dma.md](25-iommu-and-dma.md) owns the explanation of what the group means and how translation is configured. `CONFIG_HOTPLUG_PCI = y` means a PCI slot can generate add and remove events at runtime, which flow through the same `device_add()` and `device_del()` paths described above. There is no generic `CONFIG_HOTPLUG` symbol involved: the hotplug capability is per-bus, and here it is the PCI-specific option that is enabled.

### 23.11.1 Interrupt and DMA handoff

The lines in `pci_device_probe()` before `__pci_device_probe()` are a good example of generic and bus-specific responsibility. `pci_assign_irq()` at `drivers/pci/pci-driver.c:444` chooses the interrupt routing for the function, using interrupt remapping data when available; `pcibios_alloc_irq()` at line 446 performs the architecture-specific allocation. Both run before the driver's probe so that `request_irq()` inside a driver sees an initialized IRQ number. If either step fails, the function returns early and the device stays unbound. The interrupt delivery path itself is owned by [10-interrupts-and-exceptions.md](10-interrupts-and-exceptions.md).

DMA setup is handled on the generic side. `really_probe()` calls `dev->bus->dma_configure` at `drivers/base/dd.c:641`, and PCI installs a bus method that derives the DMA mask and, when an IOMMU is present, populates `dev->iommu_group`. The `driver_managed_dma` flag in `struct pci_driver` and in `struct platform_driver` lets a driver opt out of the default DMA configuration when it manages its own address space; [25-iommu-and-dma.md](25-iommu-and-dma.md) owns the consequences of that choice. On detach, `really_probe()`'s error path and `driver_detach()` call `dma_cleanup()` to reverse the configuration. This is the third callback, after `match` and `probe`, that the generic core invokes without knowing which bus it mediates.

## 23.12 Platform devices and firmware matching

### 23.12.1 Device tree as an alternative description

A device tree is a hierarchical description of hardware passed from firmware to the kernel. A node carries a `compatible` string, registers, and interrupts, and the kernel turns nodes into `struct platform_device` objects. `struct device_node` at `include/linux/of.h:48` is the in-kernel representation, and `struct device` has an `of_node` pointer to it. Matching is done by `of_match_device()` at `drivers/of/device.c:26`, which compares the driver's `of_match_table` against the node's compatible strings. `of_driver_match_device()` at `include/linux/of_device.h:20` is the wrapper that the driver core calls.

In the reference build `CONFIG_OF` is NOT SET, so the inline stub at `include/linux/of_device.h:45` returns zero and no device-tree node is enumerated on this x86_64 configuration. The mechanism is still worth explaining because it is a first-class driver-core path: the `of_match_table` pointer exists unconditionally, `platform_match()` always tries the OF branch first, and the same driver source can be compiled for a build that enables `CONFIG_OF` without changing its match table. The x86 select sites that would enable it are `X86_INTEL_CE` at `arch/x86/Kconfig:661` and `OLPC` at `arch/x86/Kconfig:3019`, neither of which is active here.

### 23.12.2 ACPI as the active description

ACPI is the firmware description used on the reference build. `CONFIG_ACPI` is enabled by `default y if X86` at `drivers/acpi/Kconfig:9-16`. ACPI enumeration creates `struct acpi_device` objects and, for many simple peripherals, companion `struct platform_device` objects through `acpi_create_platform_device()`, declared at `include/linux/acpi.h:732`. A driver's `acpi_match_table` is an array of `struct acpi_device_id` matching ACPI hardware IDs; `acpi_match_device()` at `drivers/acpi/bus.c:952` performs the lookup, and `acpi_driver_match_device()` at `include/linux/acpi.h:727` is the wrapper called by `platform_match()`.

ACPI also carries interrupt and DMA descriptions, power resources, and the `_DSM` method interface that drivers query through `acpi_evaluate_dsm()`. Those details belong to the ACPI subsystem rather than to the driver core; the only point needed here is that ACPI can supply both the device object and the identity used to match a driver, so it is a complete alternative to device tree for platform enumeration. `acpi_device_uevent_modalias()` at `drivers/base/platform.c:1370` is how the platform bus exports the matching identity to user space for module autoloading.

### 23.12.3 The platform_match order

`platform_match()` at `drivers/base/platform.c:1335` is a compact illustration of the two description paths coexisting:

1. If `pdev->driver_override` is set, compare it with `drv->name` and return the result. A user-space override wins over every firmware identity.
2. Try `of_driver_match_device()`. This is a no-op in the reference build but is compiled for configurations with `CONFIG_OF`.
3. Try `acpi_driver_match_device()`. This is the active firmware path on x86_64.
4. If `pdrv->id_table` is present, call `platform_match_id()` at `drivers/base/platform.c:1079`, which walks the table comparing `pdev->name`.
5. Fall back to `strcmp(pdev->name, drv->name)`.

`platform_probe()` at `drivers/base/platform.c:1379` is the corresponding bus-level probe. It rejects drivers registered through `platform_driver_probe()` with `-ENXIO`, configures clocks through `of_clk_set_defaults()`, attaches power domains with `dev_pm_domain_attach()`, and then calls the driver's `probe` when present. It converts `-EPROBE_DEFER` to `-ENXIO` when `prevent_deferred_probe` is set. The symmetry with the PCI path is exact: a generic core calls a bus match, a bus probe, and a driver probe, and the bus decides how firmware identity is translated into a match.

### 23.12.4 The generic firmware node

`struct device` carries both `of_node` and `fwnode`. The first is specific to device tree; the second is a `struct fwnode_handle` at `include/linux/fwnode.h:52` and is the abstraction that lets generic code ask firmware questions without knowing which description is active. `is_of_node()` and `is_acpi_node()` classify a handle, `device_set_node()` attaches one to a device, and `__add_disk()` uses it to pass the controller's firmware description down to the disk. When `CONFIG_OF` is NOT SET, an OF-typed handle is not produced by the x86_64 enumeration path, but the field and the helpers are still compiled because other subsystems consume them. This is the same pattern as the two match tables in `struct device_driver`: the structures are unconditional, and the configuration decides which branch carries data. Generic code therefore sees one firmware interface, while `platform_match()` remains the place where the two description styles are actually distinguished.

## 23.13 The block device view of the device model

Chapter 20 established that a block device exposes its queue and elevator through sysfs. The object behind those attributes is a `struct gendisk` at `include/linux/blkdev.h:143`, and its device-model presentation is subtle. `disk_to_dev()` at `include/linux/blkdev.h:259` returns `&disk->part0->bd_device`, not an address inside the gendisk itself. `struct block_device` at `include/linux/blk_types.h:41` embeds a `struct device` as `bd_device`; the comment above the macro explains that the gendisk is refcounted by partition zero and that the same `bd_device` is used for sysfs presentation. `dev_to_disk()` at `include/linux/blkdev.h:257` is the inverse.

`__add_disk()` at `block/genhd.c:431` sets up that device. It assigns `ddev->parent` to the physical parent device, sets the name from `disk_name`, optionally sets the firmware node, and sets `devt` from the major and first minor unless the disk is hidden. It calls `device_add()` so the complete registration sequence of section 23.5 runs, then links the device into the legacy `/sys/block` directory. `device_add_disk()` at `block/genhd.c:624` is the public entry point that calls `add_disk_fwnode()`. The `queue_kobj` member of `struct gendisk` at `include/linux/blkdev.h:180` creates the `queue/` subdirectory where chapter 20's attributes live.

This is the handoff to chapter 24. The device model provides the parent relationship, the `devt`, the `struct class`, the sysfs placement, and the uevent stream. Chapter 24 takes the same `devt` and installs a `cdev`, then registers `struct file_operations` so that opening `/dev/<name>` reaches the block driver. This chapter deliberately stops before major-number allocation rules, `cdev_init()`, and the `open`/`release` methods; those are owned by chapter 24. The canonical names produced here are `struct device`, `dev_name()`, `devt`, `struct class`, `device_add()`, `struct device_driver`, `struct bus_type`, and `kobject_uevent()`.

### 23.13.1 Partitions and disk identity

A disk is not the only device presented by the block layer. `struct block_device` is also the object for each partition, and `part0` is the whole-disk block device. `disk_to_dev()` always resolves to `part0->bd_device`, so the device-model identity of a gendisk is carried by its partition-zero object. `bdev_nr_sectors()` reports the size used by `__add_disk()` to reject a disk larger than the supported maximum before registration. The `block_class` `dev_uevent` callback adds `DISKSEQ` to events so user space can distinguish a recreated disk from a renamed one. `dev_set_uevent_suppress()` is set before `device_add()` and cleared after the partition table is scanned, which is why a newly attached disk typically produces one useful event rather than a burst of incomplete ones.

Partitions registered after the disk are represented by additional `struct block_device` objects with their own `bd_device` and their own `devt`, and they appear under the disk's kobject in sysfs. They are not separate `struct gendisk` objects and do not get their own driver binding; the driver bound to the parent device serves them all. This is the concrete reason the device model must distinguish a bus relationship from a class relationship and from a parent-child hierarchy: the disk, its partitions, and the controller they sit behind are three different edges in three different structures. Chapter 24 uses the `devt` values established here when it creates device nodes, but it does not re-derive the partition layout or the sysfs placement.

## 23.14 Interactions with other subsystems

[20-block-layer.md](20-block-layer.md) is the producer whose sysfs exposure this chapter consumes. Queue knobs, elevator selection, and limits live there; this chapter explains the device object that hosts the `queue/` directory and the class that places the disk under `/sys/block`. [24-char-and-block-drivers.md](24-char-and-block-drivers.md) is the consumer of the names established here; it does not redefine `struct device`, `devt`, or the sysfs hierarchy. [25-iommu-and-dma.md](25-iommu-and-dma.md) owns the IOMMU group and DMA mapping machinery that the `dma_configure` hook and `iommu_group` field point into. [10-interrupts-and-exceptions.md](10-interrupts-and-exceptions.md) owns interrupt request and free; this chapter shows only the managed wrapper. [12-synchronization.md](12-synchronization.md) owns the mutexes, klists, and wait queues used by the attach and deferred-probe paths. [06-system-calls-and-entry.md](06-system-calls-and-entry.md) owns the transition that user-space event handling eventually crosses. [28-tracing-and-observability.md](28-tracing-and-observability.md) consumes bus notifier events and driver-model trace points; its implementation is out of scope here. [30-modules-and-livepatch.md](30-modules-and-livepatch.md) owns module ownership and the `THIS_MODULE` argument that the registration macros supply. [26-namespaces-and-cgroups.md](26-namespaces-and-cgroups.md) owns the cgroup hierarchy used by block I/O controllers, which is a different hierarchy from the device tree described here. [18-virtual-filesystem.md](18-virtual-filesystem.md) owns the inode and dentry objects that sysfs and devtmpfs build upon.

The negative boundaries are equally explicit. This chapter does not describe how a request is dispatched to hardware, how a major number is allocated, how a `cdev` is installed, how an IOMMU maps a DMA address, how an interrupt is delivered, or how a tracepoint is implemented. Each of those has one owning chapter, and the links above are the route to it.

## 23.15 Configuration summary

The table records the exact symbols and states used in this chapter. States combine the defconfig with Kconfig defaults and select chains where the defconfig has no line.

| Symbol | Reference state | Evidence and consequence |
|---|---|---|
| `CONFIG_PCI` | `=y` | `arch/x86/configs/x86_64_defconfig:124`. PCI is an active enumeration path. |
| `CONFIG_PCIEPORTBUS` | `=y` | `arch/x86/configs/x86_64_defconfig:125`. PCIe port services are compiled. |
| `CONFIG_HOTPLUG_PCI` | `=y` | `arch/x86/configs/x86_64_defconfig:126`. PCI slot hotplug is compiled; no generic `CONFIG_HOTPLUG` exists. |
| `CONFIG_DEVTMPFS` | `=y` | `arch/x86/configs/x86_64_defconfig:129`. Device nodes are created from `devt`. |
| `CONFIG_DEVTMPFS_MOUNT` | `=y` | `arch/x86/configs/x86_64_defconfig:130`. `/dev` is mounted early. |
| `CONFIG_DEBUG_DEVRES` | `=y` | `arch/x86/configs/x86_64_defconfig:131`; defaultless at `drivers/base/Kconfig:141-143`. Managed-resource logging is available. |
| `CONFIG_SYSFS` | enabled (`default y`) | `fs/sysfs/Kconfig:2-5`; no literal defconfig line. The whole sysfs tree is compiled. |
| `CONFIG_ACPI` | enabled (`default y if X86`) | `drivers/acpi/Kconfig:9-16`; no literal defconfig line. ACPI is the active firmware match path. |
| `CONFIG_OF` | NOT SET | Defaultless at `drivers/of/Kconfig:11-17`; no enabled x86_64 select chain. `of_match_table` exists but the match stub returns zero. |
| `CONFIG_DEBUG_DRIVER` | NOT SET | Defaultless and `depends on DEBUG_KERNEL` at `drivers/base/Kconfig:130-132`. Verbose driver-core logging is inactive. |
| `CONFIG_UEVENT_HELPER` | NOT SET | Defaultless bool at `drivers/base/Kconfig:7-8`, absent from defconfig. Uevents use netlink listeners, not a forked helper. |

Two traps are worth naming. A missing defconfig line does not imply a missing feature: `CONFIG_SYSFS` and `CONFIG_ACPI` are both enabled by Kconfig defaults. Conversely, a field can exist in a structure while its behavior is absent: `of_match_table` is always present in `struct device_driver`, but with `CONFIG_OF` NOT SET the `of_driver_match_device()` stub never matches. The correct description of this build is therefore "device-tree matching is a driver-core mechanism and an alternative platform description, not an active x86_64 defconfig enumeration path."

## 23.16 Further reading

The official documentation in the 6.18 source tree that matches this chapter is `Documentation/driver-api/driver-model/overview.rst` for the object model as a whole, `Documentation/driver-api/driver-model/bus.rst`, `Documentation/driver-api/driver-model/driver.rst`, `Documentation/driver-api/driver-model/device.rst`, and `Documentation/driver-api/driver-model/binding.rst` for the registration and bind vocabulary, and `Documentation/driver-api/driver-model/platform.rst` for platform devices. Managed resources are documented in `Documentation/driver-api/driver-model/devres.rst`; PCI driver registration in `Documentation/driver-api/pci/pci.rst`; ACPI enumeration in `Documentation/driver-api/acpi/index.rst`; and device-tree usage in `Documentation/devicetree/usage-model.rst`. The sysfs conventions are described in `Documentation/filesystems/sysfs.rst` and the kobject API in `Documentation/core-api/kobject.rst`. This tree has no separate Linux-based-ACPI overview document under `Documentation/driver-api/acpi`, so that path is not cited. The implementation files `drivers/base/core.c`, `drivers/base/bus.c`, `drivers/base/driver.c`, `drivers/base/dd.c`, `drivers/base/base.h`, `drivers/base/platform.c`, `drivers/pci/pci-driver.c`, `lib/kobject.c`, `lib/kobject_uevent.c`, and `drivers/base/devres.c` remain the final authority for the control flow described above.
