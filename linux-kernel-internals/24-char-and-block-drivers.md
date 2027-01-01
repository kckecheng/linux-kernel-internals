# Chapter 24: Character and block drivers

This chapter describes the driver-side registration and open paths that turn a `dev_t` into an operable character or block device node on Linux 7.4 x86_64, consuming the device model from [23-device-model-and-drivers.md](23-device-model-and-drivers.md) and the block-layer queue concepts from [20-block-layer.md](20-block-layer.md). This chapter implements its own material and consumes C7 via [Chapter 18, Virtual filesystem](18-virtual-filesystem.md).

Validated against: Linux 7.4 (x86_64)

## 24.1 Two node kinds, one registration problem

A device driver usually has two distinct jobs. The first job is discovery and hardware control: find a controller, map registers, request interrupts, move data, and respond to removal. The second job is presentation: give user space a stable name in `/dev`, arrange that `open()` on that name reaches driver code, and make the object appear in sysfs so that management tools can find it. [23-device-model-and-drivers.md](23-device-model-and-drivers.md) owns the first half's common structure: `struct device`, `struct device_driver`, buses, classes, kobjects, and uevents. [20-block-layer.md](20-block-layer.md) owns the queue side of storage: the `struct bio`, the request queue, tagging, and scheduling. This chapter owns the narrow but essential seam between those halves: how a major/minor pair is allocated, how a character dispatch object is installed, how a disk is made visible, and what happens when a process opens the resulting node.

The seam matters because the same `/dev` namespace contains two kinds of special files with different internal contracts. A character node is opened through `def_chr_fops` in `fs/char_dev.c:451`, which looks up a `struct cdev` in `cdev_map` and replaces the file's operations with the driver's `struct file_operations`. A block node is opened through `def_blk_fops`, a `struct file_operations` at `block/fops.c:1020`, which goes through the generic block open path and eventually calls the `open` member of `struct block_device_operations`, not a `cdev`-owned file-operations table. Treating the two paths as interchangeable produces subtle bugs: a character driver that tries to set a gendisk, or a block driver that tries to install a `cdev` for its whole disk, is using the wrong registration vocabulary.

> **Concept anchor (C7):** At the operating-system level, the file abstraction turns devices into named byte streams in a unified namespace, so `open` and the usual read and control operations route to the right handler regardless of the underlying hardware; caching and writeback reconcile memory speed with storage persistence. The kernel must provide special files in `/dev` whose inodes carry a device number and whose file-operations table dispatches into driver code. Chapter 18 owns the inode, dentry, and VFS open machinery; see [Chapter 18, Virtual filesystem](18-virtual-filesystem.md). This chapter starts after a special inode already exists: it allocates the major and minor pair, installs a `struct cdev` or a `struct gendisk`, and arranges that the first `open()` on the node reaches the correct `file_operations` or `block_device_operations` table. It does not re-derive generic pathname resolution, which is why the character and block node paths can be described here without restating the VFS layer.

The word "registration" is therefore deliberately split here. Character registration means reserving a `dev_t`, initializing a `struct cdev`, and publishing its operation table under that number. Block registration means reserving or receiving a device number, allocating and initializing a `struct gendisk`, adding that disk to the device model and block sysfs, and letting the generic block file operations dispatch into the disk's operation table. A major number alone creates no node, and a device node alone creates no driver behavior. The two are connected by the lookup paths described below.

### 24.1.1 Ownership boundary

This chapter consumes names, not implementations, from its neighbors. From chapter 23 it takes `struct device`, `devt`, `dev_name()`, `device_add()`, `struct class`, and the fact that a device object produces a sysfs directory and a uevent stream. It does not re-explain kobject lifetime, bus matching, deferred probe, or power management. From chapter 20 it takes `struct request_queue`, `struct blk_mq_ops`, queue limits, and the idea that a submitted bio becomes a request. It does not re-derive bio splitting, elevator selection, request tagging, or completion. [18-virtual-filesystem.md](18-virtual-filesystem.md) owns `struct inode`, `struct dentry`, and the VFS open machinery; this chapter starts after a special inode already carries a `dev_t`. [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md) owns the mapping and dirty-page behavior that a block file's `f_mapping` participates in. [25-iommu-and-dma.md](25-iommu-and-dma.md) owns DMA mapping and IOMMU domains, which a driver may need for data transfer but which are not part of node registration. [30-modules-and-livepatch.md](30-modules-and-livepatch.md) owns module loading and the `THIS_MODULE` ownership reference that appears in operation tables.

The canonical names produced here are the ones later development guidance should use without ambiguity: `alloc_chrdev_region()`, `register_chrdev_region()`, `unregister_chrdev_region()`, `cdev_init()`, `cdev_alloc()`, `cdev_add()`, `cdev_del()`, `cdev_device_add()`, `cdev_device_del()`, `register_blkdev()`, `__register_blkdev()`, `blk_alloc_disk()`, `__blk_alloc_disk()`, `device_add_disk()`, `add_disk()`, `blk_register_queue()`, `del_gendisk()`, `put_disk()`, `blkdev_open()`, `do_vfs_ioctl()`, `vfs_ioctl()`, `unlocked_ioctl`, and `compat_ioctl`. When chapter 30 discusses registration cleanup or driver skeletons, these are the exact symbols to cite.

The negative boundary is equally important. This chapter does not describe how a PCI device is matched to a driver, how a request reaches `queue_rq`, how a folio is written back, how a cgroup throttles I/O, or how an IOMMU translates a DMA address. It explains the objects and functions that make a node exist and that route the first system call into the correct driver method.

### 24.1.2 Reference build and configuration facts

The source of truth is the Linux 7.4 source tree and the reference configuration is upstream `arch/x86/configs/x86_64_defconfig`. Four configuration facts determine what a reader should expect on the reference x86_64 build.

`CONFIG_DEVTMPFS` is `=y` at `arch/x86/configs/x86_64_defconfig:129`.
`CONFIG_DEVTMPFS_MOUNT` is `=y` at `arch/x86/configs/x86_64_defconfig:130`. Device nodes backed by `devt` are therefore created automatically and `/dev` is mounted early. This is why a driver that calls `device_add()` with a nonzero `devt` can rely on a node appearing without a userspace `mknod` step. In `device_add()`, `device_create_file()` for the `dev` attribute at `drivers/base/core.c:3728` guards the node path with `MAJOR(dev->devt)` and calls `devtmpfs_create_node()` at `drivers/base/core.c:3737`.

`CONFIG_BLOCK` is enabled by `default y` at `block/Kconfig:4-7` and has no literal defconfig line.
The correct statement is "enabled by default," not "absent from the defconfig." The whole block path discussed here is compiled in the reference build.
`CONFIG_BLOCK_LEGACY_AUTOLOAD` is also enabled by `default y` at `block/Kconfig:29-31`, again with no literal defconfig line. Its effect is visible in `__register_blkdev()` at `block/genhd.c:234`, where lines 274-276 store the legacy probe callback only when that symbol is enabled, and in `block/bdev.c:863`, where `blkdev_get_no_open()` can retry module autoloading and look up the inode again. The warning printed there calls the feature deprecated, so the state is accurately described as enabled by default but legacy.

There is no `CONFIG_CDEV` symbol in this tree. Character-device support is part of the core filesystem and device-model code, and there is no configuration switch to cite for `struct cdev` or `cdev_add()`. Inventing such a symbol would misstate the build; the correct evidence is `include/linux/cdev.h` and `fs/char_dev.c`.

> **Then and now:** The 2.6-era pattern of claiming a whole major with `register_chrdev()` and a fixed 256-minor block still exists as a compatibility inline helper at `include/linux/fs.h:2648`, but it is not the recommended path for a new driver. Current code separates number allocation from dispatch installation: `alloc_chrdev_region()` or `register_chrdev_region()` chooses the `dev_t`, and `cdev_init()` plus `cdev_add()`, or `cdev_device_add()` when a `struct device` owns the lifetime, install the `struct file_operations` mapping.

## 24.2 Key data structures

### 24.2.1 Device numbers: major, minor, and `dev_t`

A special file is identified by a `dev_t`, conventionally displayed as `major:minor`. The major number selects a driver class; the minor number selects an instance or subdevice within that class. A driver that owns several instances usually reserves a contiguous minor range so that one operation table can serve all of them.

The kernel's internal encoding is defined in `include/linux/kdev_t.h:7-12`: `MINORBITS` is 20, `MINORMASK` is one less than `1 << MINORBITS`, and `MAJOR()`, `MINOR()`, and `MKDEV()` shift and mask accordingly. The userspace-facing definitions at `include/uapi/linux/kdev_t.h:10-12` use a smaller visible encoding, because legacy external formats cannot represent the full internal range. Both worlds use the same conceptual pair of operations: extract the major, extract the minor, or combine them into one `dev_t`. Driver code should use the accessors rather than open-coding shifts, because the internal split is wider than the historical 8-bit minor field.

Character major allocation has two dynamic ranges. `include/linux/fs.h:2631-2636` defines `CHRDEV_MAJOR_MAX` as 512, `CHRDEV_MAJOR_DYN_END` as 234, `CHRDEV_MAJOR_DYN_EXT_START` as 511, and `CHRDEV_MAJOR_DYN_EXT_END` as 384. `find_dynamic_major()` at `fs/char_dev.c:66` scans from 255 down to 234 and then from 511 down to 384. `alloc_chrdev_region()` passes major zero to `__register_chrdev_region()` at `fs/char_dev.c:98`, which calls `find_dynamic_major()` at `fs/char_dev.c:125`. A driver that asks for a specific major must instead use `register_chrdev_region()` and accept `-EBUSY` if that major and minor range are already claimed.

Major limits are also enforced on the block side. `BLKDEV_MAJOR_MAX` is 512 at `include/linux/blkdev.h:1662`. `__register_blkdev()` at `block/genhd.c:234` rejects a major at or above that value at line 259. Modern disks normally do not consume a traditional major at all: when `disk->major` is zero, `__add_disk()` calls `blk_alloc_ext_minor()` and assigns `BLOCK_EXT_MAJOR` at `block/genhd.c:478-487`. `BLOCK_EXT_MAJOR` is 259 in `include/uapi/linux/major.h:175`. The comment at `include/linux/blkdev.h:145-148` is explicit that new drivers should not set `major`, `first_minor`, or `minors`; the block core allocates them. The practical consequence is that most new block drivers should not call `register_blkdev()` merely to get a number. Calling it reserves a name and, in the legacy-autoload configuration, a callback; the disk's actual `devt` comes from the extended allocation path.

### 24.2.2 `struct cdev`

`struct cdev` is declared at `include/linux/cdev.h:14` and is small enough to be embedded in a driver's own object. Its fields are the whole character registration contract:

- `kobj` is the embedded kobject. It gives the cdev a reference count, a parent link, and a release path.
- `owner` is the module that owns the operations and should be `THIS_MODULE` for a loadable driver.
- `ops` points at the `struct file_operations` table that will be installed into an opened file.
- `list` links every inode that has cached this cdev in `inode->i_cdev`.
- `dev` is the first `dev_t` served by this cdev.
- `count` is the number of consecutive minor numbers served.

`cdev_init()` at `fs/char_dev.c:657` zeroes the structure, initializes the list head, initializes the kobject with `ktype_cdev_default`, and stores the operations pointer. It does not allocate memory and does not publish the cdev. `cdev_alloc()` at `fs/char_dev.c:639` is the alternative when the driver wants a separately allocated cdev; it uses `ktype_cdev_dynamic`, whose release function frees the object. The choice is a lifetime decision. Embedded cdevs are freed with their containing object; allocated cdevs are freed by the cdev release path.

The two kobj types matter in error paths. `cdev_init()` uses `ktype_cdev_default`, whose release callback at `fs/char_dev.c:607` purges cached inodes and drops the parent kobject but does not free the memory. `cdev_alloc()` uses `ktype_cdev_dynamic`, whose release callback at `fs/char_dev.c:616` also calls `kfree()`. A driver that mixes these conventions either leaks or frees storage still referenced by another object.

### 24.2.3 Operation tables and ioctl fields

`struct file_operations` at `include/linux/fs.h:1925` is the dispatch table for all file-like objects. A character driver normally supplies `owner`, `open`, `release`, `read`, `write`, `llseek`, and optionally `unlocked_ioctl` and `compat_ioctl`. The ioctl fields are at `include/linux/fs.h:1937-1938`. Both return `long`, take a `struct file *`, an unsigned command, and an unsigned long argument, and they are the modern unlocked form: the VFS no longer holds the global BKL around them.

The `owner` field is not decorative. `fops_get()` and `fops_put()` use it to keep the module loaded while a file is open, and `chrdev_open()` calls `fops_get()` before replacing the file's operations. A built-in driver can use `THIS_MODULE` as well; it resolves to the module of the compilation unit or to a suitable built-in owner. A driver with a zero owner risks having its code unloaded while a descriptor still points at it.

Ioctl command numbers are user-visible ABI. They are normally built with `_IO`, `_IOR`, `_IOW`, or `_IOWR` macros so that the direction and payload size are encoded in the command. A driver should validate the command, copy data with `copy_from_user()` and `copy_to_user()`, reject unknown commands with `-ENOTTY`, and avoid dereferencing a user pointer directly. The VFS provides some generic commands before the driver sees the rest; that split is described in section 24.4.

### 24.2.4 `struct gendisk` and `struct block_device_operations`

`struct gendisk` is declared at `include/linux/blkdev.h:144`. Its first three fields are the major, first minor, and minor count, but the comment above them says new drivers should not set them. `disk_name` holds the name used for sysfs and debugfs registration. `part_tbl` is an xarray of `struct block_device` objects, and `part0` is the whole-disk block device. `fops` points at the driver's `struct block_device_operations`, `queue` points at the `struct request_queue`, and `private_data` is the driver's own state. `open_mutex` serializes open and close changes, `bdi` is the backing-device object, `queue_kobj` represents the `queue/` directory, and `state` carries bits such as `GD_NEED_PART_SCAN`, `GD_ADDED`, and `GD_OWNS_QUEUE`.

`struct block_device_operations` is declared at `include/linux/blkdev.h:1575`. Its first two members, `submit_bio` and `poll_bio`, are the bio-based driver entry points. The `open` callback takes a `struct gendisk *` and a `blk_mode_t`, while `release` takes only the gendisk. `ioctl` and `compat_ioctl` take a `struct block_device *`, a `blk_mode_t`, a command, and an argument. `getgeo`, `check_events`, `unlock_native_capacity`, `set_read_only`, `free_disk`, `report_zones`, `devnode`, and `get_unique_id` are optional capabilities. `owner` is the module reference taken by the generic open path.

The distinction between bio-based and request-based drivers is visible here. A bio-based driver implements `submit_bio` and lets the block core perform splitting and queue handling; `__add_disk()` sets `BD_HAS_SUBMIT_BIO` for that case. A blk-mq driver instead provides a queue with `mq_ops` and must not supply `submit_bio` or `poll_bio`; `__add_disk()` at `block/genhd.c:427` rejects that combination at lines 438-448. Queue construction and dispatch are owned by chapter 20, so this chapter treats the queue as an already-defined object and explains only where it is attached to the gendisk.

### 24.2.5 The device-model bridge: `struct device` and devtmpfs

Chapter 23 established that a `struct device` with a nonzero `devt` can produce a device node. `device_add()` at `drivers/base/core.c:3645` requires a name, adds the kobject to sysfs, creates the `dev` attribute, creates the sys-dev entry, and calls `devtmpfs_create_node()` at line 3737. `devtmpfs_create_node()` at `drivers/base/devtmpfs.c:179` obtains the node name through `device_get_devnode()` and sets `S_IFBLK` or `S_IFCHR` based on `is_blockdev()`. `handle_create()` at `drivers/base/devtmpfs.c:268` calls `vfs_mknod()` with `dev->devt`, then applies mode, uid, and gid. Removal is the mirror image: `device_del()` eventually calls `devtmpfs_delete_node()` at `drivers/base/core.c:3946`, and `handle_remove()` at `drivers/base/devtmpfs.c:368` unlinks only nodes that devtmpfs itself created and whose `dev_t` still matches.

This bridge is why a driver should publish its `struct device` after the dispatch object is ready. For a character driver, `cdev_device_add()` at `fs/char_dev.c:543` calls `cdev_set_parent()`, then `cdev_add()`, and only then `device_add()`. The kerneldoc warns that userspace may open the cdev as soon as it is added, so callbacks must already be valid. For a block driver, `device_add()` is called inside `__add_disk()` after the queue and gendisk have been initialized, and the final partition scan and uevent happen in `add_disk_final()`.

The two node types therefore share the devtmpfs mechanism but not the dispatch lookup. A character inode caches `inode->i_cdev` and uses `kobj_lookup()` on `cdev_map`. A block inode is handled by the block device superblock and `def_blk_fops`; the generic path reaches `struct block_device` and then `struct gendisk`. Both ultimately use the same `dev_t`, but the objects behind that number differ.

## 24.3 Character-device registration path

### 24.3.1 Reserving a device-number range

The first decision is whether the major number is fixed or dynamic. `register_chrdev_region()` at `fs/char_dev.c:197` takes a starting `dev_t`, a count, and a name. It loops across major boundaries if the requested range crosses one, calling `__register_chrdev_region()` for each major/minor slice. On failure it unregisters the slices it already obtained. This function is appropriate when a driver owns a documented, assigned major and must present a predictable node number.

`alloc_chrdev_region()` at `fs/char_dev.c:233` is the usual choice. It calls `__register_chrdev_region(0, baseminor, count, name)` and returns the assigned `dev_t` through its output parameter. Passing major zero selects `find_dynamic_major()`. The helper records the major, base minor, count, and name in a `struct char_device_struct` hashed by `major_to_index()` at `fs/char_dev.c:45`. The name here is an ownership label, not the `/dev` filename; the actual filename comes from the `struct device` passed to devtmpfs or from a userspace-created node.

Overlap detection is straightforward but important. `__register_chrdev_region()` at `fs/char_dev.c:98` walks the hash chain and rejects any request whose `[baseminor, baseminor + minorct)` interval intersects an existing interval for the same major. It also rejects a major at or above `CHRDEV_MAJOR_MAX` and a minor range that exceeds `MINORMASK`. `unregister_chrdev_region()` at `fs/char_dev.c:310` is the inverse, walking the same ranges and freeing the records. Number registration and cdev registration are separate: releasing the number while a cdev is still published would leave a lookup entry without ownership, so teardown order must remove the cdev first and the range second.

### 24.3.2 Preparing the cdev and its operations

A driver with an embedded cdev typically calls `cdev_init()` and then sets `owner`. A driver with a dynamic cdev calls `cdev_alloc()`, checks for `NULL`, and assigns `ops` and `owner` directly. The `list` and kobject are already initialized in both cases. The operation table should be static or otherwise lifetime-matched to the module, because `chrdev_open()` stores a pointer to it in the file object.

`cdev_set_parent()` at `fs/char_dev.c:514` sets `kobj.parent` before publication. It is required when the cdev's lifetime should follow another device object; `cdev_add()` at `fs/char_dev.c:478` takes a reference on that parent at line 495. `cdev_device_add()` performs this step automatically. A standalone cdev embedded in a driver state object with no `struct device` can omit the parent, but then devtmpfs will not create a node from that cdev alone; the driver must either create a device separately or rely on userspace node creation.

A modern driver that wants both a sysfs device and a `/dev` node should use `cdev_device_add()`. Its preconditions are precise: the `struct device` must already have its `devt` set, its name must be set, and its release callback must be able to free the containing object. The helper uses `dev->devt` as the single source of truth for `cdev_add()` and calls `device_add()` so devtmpfs creates the node. If `device_add()` fails, it removes the cdev again. `cdev_device_del()` at `fs/char_dev.c:577` removes the device first and then the cdev, which prevents a new node from appearing while the dispatch entry is being torn down.

### 24.3.3 Publishing in `cdev_map`

`cdev_add()` at `fs/char_dev.c:478` stores `dev` and `count`, rejects the whiteout device number, and calls `kobj_map()` on `cdev_map` with `exact_match()` and `exact_lock()` as callbacks. `cdev_map` is initialized by `chrdev_init()` at `fs/char_dev.c:673` with `base_probe()` as the miss handler. `base_probe()` at `fs/char_dev.c:665` requests module aliases of the form `char-major-%d-%d` and then `char-major-%d`, which is why a pre-created node can trigger module loading in some configurations.

`kobj_map()` is the range lookup structure. It maps each covered `dev_t` to the cdev's kobject, and `exact_lock()` takes a cdev reference while the lookup is in progress. Once `cdev_add()` returns successfully, the device is live: `chrdev_open()` may find it and call into its operations immediately. This is why initialization must be complete before publication and why error handling after `cdev_add()` must call `cdev_del()`.

`cdev_del()` at `fs/char_dev.c:600` calls `kobj_unmap()` on the range and drops the kobject reference. Its kerneldoc states the lifetime contract explicitly: new opens are prevented, but already-open files remain callable. A driver therefore cannot assume that `cdev_del()` means no callback is running. It must keep operation code and module ownership alive until all open files are released, then complete teardown through its own state object and the release path.

### 24.3.4 Registration flowchart

The flowchart below shows the recommended modern character path. The two preparation branches correspond to an embedded cdev and a separately allocated cdev. The device branch is optional for a minimal `mknod`-based driver but is the normal path when devtmpfs should create `/dev/<name>`.

```mermaid
flowchart TD
    A["Driver probe or module init"] --> B["Choose number strategy"]
    B -->|dynamic major| C["alloc_chrdev_region(dev_t, base, count, name)"]
    B -->|assigned major| D["register_chrdev_region(from, count, name)"]
    C --> E["Prepare struct file_operations with owner"]
    D --> E
    E --> F{"Cdev lifetime"}
    F -->|embedded| G["cdev_init(cdev, fops); set owner"]
    F -->|allocated| H["cdev_alloc(); set ops and owner"]
    G --> I["cdev_set_parent() if another device owns lifetime"]
    H --> I
    I --> J{"Need devtmpfs node?"}
    J -->|no| K["cdev_add(cdev, devt, count)"]
    J -->|yes| L["Initialize struct device with devt and release"]
    L --> M["cdev_device_add(cdev, device)"]
    M --> N["cdev_add() then device_add()"]
    N --> O["device_add() calls devtmpfs_create_node()"]
    O --> P["vfs_mknod() creates /dev node"]
    K --> Q["cdev_map lookup becomes live"]
    P --> Q
    Q --> R["Unregister: cdev_device_del or cdev_del, then unregister_chrdev_region"]
```

### 24.3.5 What happens on a character open

When a process opens a character special file, the VFS first attaches `def_chr_fops` to the inode according to the file type. `chrdev_open()` at `fs/char_dev.c:372` is its `open` method. It checks `inode->i_cdev` under `cdev_lock`; on a cache miss it calls `kobj_lookup()` on `cdev_map` with `inode->i_rdev`. A missing mapping returns `-ENXIO`. On success, the kobject is converted back to its containing `struct cdev`, the inode is linked into `cdev->list`, and `cdev_get()` takes both a module reference and a kobject reference.

The next step is the operation-table swap. `fops_get(p->ops)` obtains a module reference for the driver's operations, `replace_fops()` installs them into the `struct file`, and the driver's `open` callback is invoked if present. From that point on, `read`, `write`, `ioctl`, and `release` go directly to the driver's table. This is the key difference from block devices: the character path chooses the operation table per inode at first open, while the block path uses one constant table for all block nodes and varies behavior through the gendisk.

The cache matters for repeated opens. Once `inode->i_cdev` is set, later opens skip `kobj_lookup()` and reuse the pointer. `cd_forget()` at `fs/char_dev.c:425` clears the cache when the inode forgets its special-file state, and `cdev_purge()` at `fs/char_dev.c:434` clears all cached inodes when the cdev is released. These functions maintain the invariant that no inode continues to point at a cdev whose kobject has been freed.

## 24.4 The ioctl path

### 24.4.1 Generic commands before driver commands

The native `ioctl()` system call is defined at `fs/ioctl.c:584`. It resolves the file descriptor, calls `security_file_ioctl()`, and then calls `do_vfs_ioctl()` at `fs/ioctl.c:493`. That helper handles commands that belong to the VFS regardless of device type: `FIOCLEX` and `FIONCLEX` change close-on-exec, `FIONBIO` and `FIOASYNC` change nonblocking and asynchronous state, `FIONREAD` has a regular-file fast path, and filesystem commands such as `FIFREEZE`, `FITHAW`, `FS_IOC_FIEMAP`, `FS_IOC_GETFLAGS`, and `FS_IOC_SETFLAGS` are dispatched to filesystem helpers. Some commands fall through to `file_ioctl()` for regular files; otherwise `do_vfs_ioctl()` returns `-ENOIOCTLCMD`.

The system call then calls `vfs_ioctl()` at `fs/ioctl.c:598` when the generic helper returns `-ENOIOCTLCMD`. `vfs_ioctl()` is the point that consults the file's own operation table. It is the reason a driver implements `unlocked_ioctl` rather than trying to intercept generic commands such as `FIOCLEX`. A driver's handler should therefore return `-ENOIOCTLCMD` or `-ENOTTY` for commands it does not own, allowing the VFS layering to remain intact.

For a character device, the `struct file` has already had its operations replaced by `chrdev_open()`, so `vfs_ioctl()` reaches the driver's `unlocked_ioctl` or `compat_ioctl`. For a block device, `def_blk_fops` sets `unlocked_ioctl` to `blkdev_ioctl()` at `block/fops.c:1029`. `blkdev_ioctl()` at `block/ioctl.c:747` handles generic block commands such as `HDIO_GETGEO`, `BLKPG`, `BLKGETSIZE`, `BLKBSZGET`, `BLKBSZSET`, and `BLKGETSIZE64`, then calls `blkdev_common_ioctl()`. Only if that returns `-ENOIOCTLCMD` does the check at `block/ioctl.c:793-795` call `bdev->bd_disk->fops->ioctl`. A block driver therefore sees only the commands that the generic block layer does not claim.

### 24.4.2 Compatibility and ABI discipline

The `compat_ioctl` field at `include/linux/fs.h:1938` exists because a 64-bit kernel can run user programs with a different pointer and data-layout ABI. The native x86_64 path uses `unlocked_ioctl`; the compatibility path uses `compat_ioctl` when the system call entry is the compatibility variant. `compat_ptr_ioctl()` at `fs/ioctl.c:630` is a generic helper that converts the argument with `compat_ptr()` and forwards to `unlocked_ioctl`, but its kerneldoc warns that it is valid only for commands whose payloads are compatible or ignored. A driver with pointers, padding differences, or `long` fields needs a real compatibility handler.

ABI discipline is more important than code brevity here. Once a command number is released, its direction, structure layout, and error behavior become part of the contract with user space. A driver should reject unknown commands rather than guessing, should check the payload size before copying, and should keep structures fixed-width where possible. The same rule applies to sysfs attributes created by the device model: names and formats are user-visible even when the driver is built as a module.

## 24.5 Block-device registration path

### 24.5.1 What `register_blkdev()` actually does

The brief's phrase "register a block device" has a historical ambiguity that must be resolved explicitly. `register_blkdev()` is not the implementation function. It is a two-argument macro at `include/linux/blkdev.h:1005-1006` that expands to `__register_blkdev(major, name, NULL)`. The implementation is `__register_blkdev()` at `block/genhd.c:234`. Any citation that attributes the body of the function to `register_blkdev()` is wrong, even though the macro is the name most drivers historically used.

`__register_blkdev()` maintains the `major_names` array. With a nonzero major it allocates a `struct blk_major_name`, copies the name, and inserts the entry under `major_to_index(major)`, returning `-EBUSY` if that major already exists. With major zero it scans downward for a free slot and returns the allocated major. The optional `probe` callback, passed as `NULL` by the macro, is stored only under `CONFIG_BLOCK_LEGACY_AUTOLOAD` at `block/genhd.c:274-276`. `unregister_blkdev()` at `block/genhd.c:303` removes the entry by major and checks that the name matches.

This function does not allocate a gendisk, does not create a queue, and does not create a device node. It reserves a major name and, in the legacy path, can trigger a probe from `blk_request_module()` when an old-style node is opened. The kerneldoc at `block/genhd.c:214-217` describes the callback as a pre-devtmpfs, pre-udev mechanism and says it may be removed. New drivers should let the block core allocate extended device numbers and should focus on the gendisk path below.

### 24.5.2 Allocating the gendisk and queue

`blk_alloc_disk()` is also a macro, not an implementation. It is defined at `include/linux/blkdev.h:996-1000`; it creates a static lock-class key and calls `__blk_alloc_disk(lim, node_id, &__key)`. The implementation at `block/genhd.c:1520` calls `blk_alloc_queue()` at `:1527`, then `__alloc_disk_node()`, and marks `GD_OWNS_QUEUE` on success. `__alloc_disk_node()` at `block/genhd.c:1454` allocates the gendisk, initializes its bio split pool, allocates a backing device, allocates partition zero, initializes the open mutex and partition xarray, sets the block class and disk type on the embedded device, and calls `device_initialize()`.

Queue limits are supplied through `struct queue_limits` at `include/linux/blkdev.h:383`. Important fields include `max_hw_sectors`, `max_sectors`, `max_segment_size`, `physical_block_size`, `logical_block_size`, `alignment_offset`, `io_min`, `io_opt`, discard and write-zeroes limits, zone limits, `max_segments`, `dma_alignment`, and `dma_pad_mask`. A driver that passes `NULL` gets a default zeroed limit structure from `__blk_alloc_disk()` and must set limits before use; a driver that knows its limits should pass them at allocation. Chapter 20 owns the meaning of those limits and how the block layer splits and merges against them.

After allocation, the driver fills `disk_name`, `fops`, `private_data`, and capacity. `set_capacity()` at `block/genhd.c:59` stores the sector count on partition zero and clamps anything above `BLK_DEV_MAX_SECTORS`. The driver must not set `major`, `first_minor`, or `minors` for a new disk; `__add_disk()` will choose the extended number when `major` is zero. If a driver genuinely needs a fixed major, it must also provide `minors`, and `__add_disk()` caps the count at `DISK_MAX_PARTS`. `DISK_MAX_PARTS` is defined as 256 at `include/linux/blkdev.h:58`.

### 24.5.3 Publishing the disk

`device_add_disk()` at `block/genhd.c:627` is the public registration function. It calls `add_disk_fwnode()` with a null firmware node. `add_disk()` at `include/linux/blkdev.h:797-799` is a convenience inline wrapper that calls `device_add_disk(NULL, disk, NULL)`. Both are marked `__must_check`, so drivers must handle failure.

`add_disk_fwnode()` at `block/genhd.c:588` protects the queue's hardware-queue count with the tag set's read lock for blk-mq disks, calls `__add_disk()`, and then calls `add_disk_final()` on success. The final step was moved outside the lock deliberately, because partition scanning can take `disk->open_mutex` and should not create a lock dependency.

`__add_disk()` at `block/genhd.c:427` performs the detailed work. It first validates the driver's I/O model: a blk-mq queue must not provide `submit_bio` or `poll_bio`, and a non-mq queue must provide `submit_bio`. It then chooses the device number. For an extended major it calls `blk_alloc_ext_minor()` and stores `BLOCK_EXT_MAJOR` plus the allocated minor. It suppresses uevents until partition scanning is complete, sets the parent and name on the embedded device, optionally attaches a firmware node, and sets `devt` unless the disk is hidden. It calls `device_add()` at line 499, which is the chapter 23 handoff that creates sysfs entries and the devtmpfs node.

After the device exists, `__add_disk()` creates event state, links the disk into the legacy `/sys/block` location, creates `holders` and `slaves` directories, and calls `blk_register_queue()` at `block/genhd.c:531`. `blk_register_queue()` at `block/blk-sysfs.c:950` adds the `queue` kobject, registers blk-mq sysfs attributes when appropriate, creates debugfs entries, registers independent access ranges, and performs crypto sysfs registration. This is the boundary where the queue objects described in chapter 20 become visible under the disk's device directory.

`add_disk_final()` at `block/genhd.c:405` completes publication. For a non-hidden disk it registers the whole-disk block device unconditionally with `bdev_add(disk->part0, ddev->devt)` at `:410`, scans partitions with `disk_scan_partitions()` at `:412` only when `get_capacity(disk)` is nonzero (that function sets `GD_NEED_PART_SCAN` at `:386`), clears uevent suppression at `:418`, and emits `disk_uevent(disk, KOBJ_ADD)` at `:419`. It applies backing-dev limits, registers disk events, and sets `GD_ADDED`. Deferring the event until after partition scanning is why userspace sees a coherent disk and partition set rather than a stream of partially initialized objects.

### 24.5.4 Block operation dispatch

The driver's `struct block_device_operations` is installed in `disk->fops` before `device_add_disk()`. The generic `def_blk_fops` table in `block/fops.c:1020` provides `open`, `release`, `llseek`, `read_iter`, `write_iter`, `fsync`, `unlocked_ioctl`, `splice_read`, `splice_write`, `fallocate`, and related methods. These call into the generic block layer and then into the gendisk's operation table where appropriate. A driver does not replace `def_blk_fops`; it supplies `struct block_device_operations`.

For data transfer, a bio-based driver implements `submit_bio()` and receives bios whose target is a `struct block_device` associated with the disk or one of its partitions. A blk-mq driver instead provides `mq_ops` on its queue; chapter 20 describes how `queue_rq` receives requests. Both routes converge on the same gendisk identity and on the same block-device file object in user space.

For control operations, `blkdev_ioctl()` handles generic commands and then calls `disk->fops->ioctl`. A driver-specific ioctl should therefore use a command number outside the generic block range, should return `-ENOIOCTLCMD` for commands it does not recognize if it participates in a chain, and should obey the same copy and ABI rules as a character ioctl. The `compat_ioctl` member of `struct block_device_operations` mirrors the file-operations field; `blkdev_compat_ptr_ioctl()` at `block/ioctl.c:298` is available for handlers whose payloads are pointer-compatible.

### 24.5.5 Teardown

Removal is not the literal inverse of registration in a single step, because open files and queued I/O may still hold references. `del_gendisk()` at `block/genhd.c:813` is the public removal entry point. It marks the disk dead, invalidates partitions, prevents new opens, unregisters queues and events, and waits through the paths that need to quiesce. `put_disk()` at `block/genhd.c:1554` drops the device reference allocated by `device_initialize()` and may eventually call `disk_release()`. The kerneldoc above `put_disk()` warns that for blk-mq disks it must be called before freeing the tag set when handling a probe error that never reached `add_disk()`.

A driver that called `register_blkdev()` must also call `unregister_blkdev()` with the same major and name. A driver that did not call it has no major-name entry to remove. Keeping those pairs separate avoids the common mistake of unregistering a major name while a gendisk still uses a different extended `devt`, or of leaving a stale major name after the disks are gone.

## 24.6 Block-device open path

### 24.6.1 Step by step

The block open path is intentionally centralized. Unlike the character path, it does not swap the file operations based on a lookup. The VFS sees a block special inode and attaches `def_blk_fops`; every block node then follows the same generic path.

`blkdev_open()` at `block/fops.c:659` begins with `file_to_blk_mode()`, which translates `O_RDONLY`, `O_WRONLY`, `O_RDWR`, `O_EXCL`, `O_NDELAY`, and the exclusive holder stored in `file->private_data` into `BLK_OPEN_*` bits. Those bits are defined at `include/linux/blkdev.h:130-142`. It uses the file itself as the holder for `O_EXCL`, calls `bdev_permission()` for device-cgroup and holder checks, and then calls `blkdev_get_no_open()` with `inode->i_rdev`.

`blkdev_get_no_open()` at `block/bdev.c:863` looks up the inode in `blockdev_superblock`. If no inode exists and autoload is allowed, it calls `blk_request_module()` and retries; this branch is compiled under `CONFIG_BLOCK_LEGACY_AUTOLOAD` and prints a deprecation warning when it succeeds. The helper converts the inode reference into a `struct block_device` reference by taking the kobject unless zero. On failure, `blkdev_open()` returns `-ENXIO`.

`bdev_open()` at `block/bdev.c:971` is the core of the path. If a holder is present it calls `bd_prepare_to_claim()` to establish exclusive ownership. It blocks disk events, takes `disk->open_mutex`, verifies that the disk is live with `disk_live()`, and takes a module reference through `try_module_get(disk->fops->owner)`. It then checks write access with `bdev_may_open()` and calls `blkdev_get_part()` for a partition or `blkdev_get_whole()` for the whole disk. `blkdev_get_whole()` at `block/bdev.c:769` calls `disk->fops->open` if the driver supplied it, initializes the block size on the first opener, increments `bd_openers`, and performs a partition rescan when `GD_NEED_PART_SCAN` is set.

On success, `bdev_open()` applies write-access accounting through `bdev_claim_write_access()`, completes any claim, releases the mutex, and unblocks events. It sets `FMODE_CAN_ODIRECT`, `FMODE_NOWAIT`, and `FMODE_WRITE_RESTRICTED` according to the device and open mode, points `file->f_mapping` at `bdev->bd_mapping`, samples the writeback error, and stores the holder in `file->private_data`. Those steps are the bridge from the block-layer object to the VFS file described in [18-virtual-filesystem.md](18-virtual-filesystem.md) and [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md).

Release is symmetric. `blkdev_release()` at `block/fops.c:688` calls `bdev_release()`. `bdev_release()` at `block/bdev.c:1153` syncs early if this looks like the last opener, yields write access and any claim, flushes media-change events, calls `blkdev_put_part()` or `blkdev_put_whole()`, drops the module reference, and finally drops the no-open reference with `blkdev_put_no_open()`. `blkdev_put_whole()` calls `disk->fops->release` at `block/bdev.c:765` when the driver supplied it.

### 24.6.2 Open-path diagram

```mermaid
flowchart TD
    A["User open(/dev/name)"] --> B["VFS block special inode"]
    B --> C["def_blk_fops.open = blkdev_open"]
    C --> D["file_to_blk_mode(filp)"]
    D --> E["bdev_permission(devt, mode, holder)"]
    E -->|denied| X["Return error"]
    E -->|allowed| F["blkdev_get_no_open(inode.i_rdev, true)"]
    F --> G{"blockdev_superblock inode found on first lookup?"}
    G -->|no| U["blk_request_module() under CONFIG_BLOCK_LEGACY_AUTOLOAD, then ilookup again"]
    U --> Z{"inode found after autoload retry?"}
    Z -->|no| Y["Return -ENXIO"]
    Z -->|yes| H["bdev_open(bdev, mode, holder, NULL, filp)"]
    G -->|yes| H
    H --> I{"holder present?"}
    I -->|yes| J["bd_prepare_to_claim()"]
    I -->|no| K["block events and open_mutex"]
    J --> K
    K --> L["disk_live() and try_module_get(fops.owner)"]
    L --> M{"partition or whole disk?"}
    M -->|partition| N["blkdev_get_part()"]
    M -->|whole| O["blkdev_get_whole()"]
    O --> P["disk.fops.open(disk, mode) if present"]
    N --> O
    P --> Q["first-open block size and bd_openers"]
    Q --> R["bdev_claim_write_access() and finish claim"]
    R --> S["Set file modes and f_mapping"]
    S --> T["Return zero to VFS"]
```

## 24.7 Minimal driver walkthroughs

The following sketches are intentionally small. They name only kernel functions and structures verified above; driver-local callbacks such as `mini_open` are placeholders whose bodies are the driver's own work. They are not complete compilable modules because error paths, concurrency, and hardware setup are driver-specific.

### 24.7.1 Character device

A minimal character driver with a dynamically allocated major follows this order:

1. Define a static `struct file_operations` with `owner`, `open`, `release`, `read`, `write`, and `unlocked_ioctl`.
2. Call `alloc_chrdev_region(&devt, 0, 1, "mini")` and save the returned number.
3. Call `cdev_init(&mini->cdev, &mini_fops)` and set `mini->cdev.owner = THIS_MODULE`.
4. Initialize a `struct device` owned by the driver state: set its `release` callback, set `devt` to the allocated number, set a name, and call `device_initialize()`.
5. Call `cdev_device_add(&mini->cdev, &mini->dev)`. This publishes the cdev and then calls `device_add()`, which creates the devtmpfs node because `devt` is nonzero.
6. Teardown in the reverse order: `cdev_device_del(&mini->cdev, &mini->dev)`, then `unregister_chrdev_region(devt, 1)`, then drop the driver's own references.

A driver that deliberately does not want a device-model object can skip steps four and five and call `cdev_add()` directly, but then no devtmpfs node is created from the cdev; userspace must create the node with the matching `dev_t`. That is a valid minimal exercise, not the recommended integrated path.

The callback bodies follow the ordinary file contract. `open` stores driver state in `file->private_data`, `read` and `write` copy bytes with the user-copy helpers, `unlocked_ioctl` validates its command and returns `-ENOTTY` otherwise, and `release` frees per-open state. Because `cdev_del()` does not wait for already-open files, per-open state must have its own reference or lifetime rule.

### 24.7.2 Block device

A minimal bio-based block driver follows a different order:

1. Fill a `struct queue_limits` with the device's logical block size, maximum sectors, segment limits, and alignment.
2. Call `blk_alloc_disk(&lim, node)` and check the returned pointer with `IS_ERR()`. Remember that this is a macro which calls `__blk_alloc_disk()`.
3. Set `disk->fops` to a static `struct block_device_operations` with `owner`, `open`, `release`, and `submit_bio`. Set `disk->disk_name` and `disk->private_data`. Do not set `major`, `first_minor`, or `minors`.
4. Call `set_capacity(disk, sectors)` after the device is capable of reading that range.
5. Call `device_add_disk(parent, disk, NULL)` or `add_disk(disk)`, and handle its return value.
6. On removal, call `del_gendisk(disk)` followed by `put_disk(disk)`. If the driver also called `register_blkdev()`, call `unregister_blkdev()` with the same major and name.

The `open` callback receives a `struct gendisk *` and a `blk_mode_t`; it should check media state and return zero or a negative error. The `release` callback handles the last-opener transition. The `submit_bio` callback receives bios and is responsible for completing them; queue construction, splitting, and scheduling are chapter 20's subject. A driver using blk-mq supplies a `struct blk_mq_ops` table and a tag set instead of `submit_bio`, but the gendisk registration and open path remain the same.

### 24.7.3 Failure ordering and race control

Registration code is mostly straightforward on the success path and subtle on failure paths. The reason is that publication is the moment when another thread can enter the driver. Before `cdev_add()` or `device_add_disk()` returns, the driver still controls the object; after publication, user space may already hold a descriptor and invoke callbacks. Every error branch must therefore be written with the question "what can another thread see now?" in mind.

For a character driver, the safest order is allocate the number range, initialize the cdev, initialize the device object, publish the cdev and device atomically through `cdev_device_add()`, and only then consider registration complete. If `alloc_chrdev_region()` fails, no number was reserved and no cdev exists. `cdev_init()` cannot fail because it only initializes memory, but `device_initialize()` and name setup must still succeed before publication. If `cdev_device_add()` fails, its own implementation removes the cdev when `device_add()` fails; the caller still needs to release the number range with `unregister_chrdev_region()` and drop any references it owns. A driver that instead calls `cdev_add()` and `device_add()` separately must implement the same rollback itself, including the window in which the cdev is live but no devtmpfs node exists.

The comment above `cdev_device_add()` at `fs/char_dev.c:540` is worth reading carefully: callers must assume userspace was able to open the cdev and call its callbacks even if the function fails. This is not a theoretical race. A process can observe the node, call `open()`, and reach `chrdev_open()` before the registering thread resumes from `device_add()`. The operation table, module ownership, and all data needed by `open` must therefore be valid before the call. A driver that fills in state after `cdev_device_add()` returns has a race even if it never fails on a test machine.

`cdev_del()` also has an asymmetric contract. It removes the cdev from `cdev_map` and drops the kobject reference, but its kerneldoc at `fs/char_dev.c:596` says an already-open cdev remains callable. This means that freeing the driver state immediately after `cdev_del()` is wrong. The driver needs a separate lifetime mechanism for open files, typically a per-file reference on the state object taken in `open` and released in `release`. Module ownership is handled by the cdev and file-operations references, but internal state is the driver's responsibility.

For a block driver, the analogous ordering is enforced by the block core. `blk_alloc_disk()` must succeed before any gendisk fields are used. The queue and limits must be ready before `device_add_disk()`, because `device_add()` creates sysfs entries and the devtmpfs node and because `add_disk_final()` can scan partitions. `__add_disk()` at `block/genhd.c:427` suppresses uevents at line 490 and clears suppression only after partition scanning in `add_disk_final()`, so userspace should not receive an add event for a disk whose partitions are only partially visible. If `device_add_disk()` fails, the driver must not call `add_disk_final()` itself; the helper already returns an error and the driver must fall back through `put_disk()` and any queue or tag-set cleanup required by its allocation path.

`GD_ADDED` marks successful completion. Code that checks `disk_live()` during `bdev_open()` is checking state that is made visible by the registration path. A driver that calls `set_capacity()` after `device_add_disk()` can therefore expose a zero-capacity disk to a concurrent opener. The correct pattern is to set capacity and all queue limits before publication. Media that can change size later should use the notification helpers owned by the block layer rather than mutating capacity beneath an open path.

Teardown races are managed by `del_gendisk()` and the open mutex, but drivers still need to respect the order. `del_gendisk()` prevents new opens and invalidates existing state; `put_disk()` releases the last device reference. For blk-mq, the warning above `put_disk()` matters: if probe failed before `add_disk()`, the disk must be put before the tag set is freed. Freeing the tag set first leaves a gendisk pointing at freed queue state. A driver that called `register_blkdev()` has a third object to unregister, but that object's lifetime is independent of the gendisk's device reference.

### 24.7.4 Node names, permissions, and identity

Devtmpfs creates nodes but does not invent policy. `devtmpfs_create_node()` at `drivers/base/devtmpfs.c:179` calls `device_get_devnode()` to obtain the name, mode, uid, and gid. If the driver or class does not supply a mode, `drivers/base/devtmpfs.c:194-195` sets `0600`. It then adds `S_IFCHR` or `S_IFBLK` based on `is_blockdev()`. `handle_create()` calls `vfs_mknod()` with `dev->devt`, applies the requested mode and ownership with `notify_change()`, and marks the inode as kernel-created by storing the devtmpfs thread pointer in `i_private`.

That marker is used during removal. `dev_mynode()` at `drivers/base/devtmpfs.c:347` verifies three things before allowing an unlink: the inode was created by this devtmpfs instance, the file type matches the device type, and `inode->i_rdev` matches `dev->devt`. A user-created node with the same name is therefore not deleted when the device disappears. A node overwritten by a user with different permissions is also protected, because `i_private` no longer identifies it as the kernel's node. This is a useful safety property: drivers should not assume they own every pathname in `/dev`.

The name itself comes from the device model. A character driver normally sets a name with `dev_set_name()` on its `struct device` or lets a class helper generate one. A block driver sets `disk_name`; `__add_disk()` copies that string into `dev_set_name()` at `block/genhd.c:494`. `block_devnode()` at `block/genhd.c:1336` gives the gendisk's `fops->devnode` callback a chance to override the node name or permissions, which is how unusual block devices can request nondefault modes. The name is user-facing but not authoritative: the kernel identifies the device by `dev_t`, and udev rules commonly use sysfs attributes and the disk sequence number to establish stable names.

Disk identity deserves special care because names can be reused. `block_class` at `block/genhd.c:1331` supplies `block_uevent()`, which adds `DISKSEQ` to the event environment. The comment above `diskseq` at `block/genhd.c:38-52` explains why: uevent delivery is lossy, names can be reused, and a user process that creates a loop device needs to distinguish a new instance from an older one with the same name. `inc_diskseq()` is called during gendisk allocation. A driver should not invent its own identity scheme in the registration path; the block core already provides one.

Minor numbers are also identity. A character cdev with `count` greater than one serves a range, and `chrdev_open()` uses the exact `dev_t` to find the mapping. A block gendisk with partitions has a whole-disk `block_device` and additional partition `block_device` objects. `bdev_open()` chooses `blkdev_get_part()` or `blkdev_get_whole()` based on the target, and partition zero represents the whole disk. The driver's `open` callback receives the gendisk in both cases, so a driver that needs partition-specific state must derive it from the `struct block_device` available elsewhere in the block path, not from a separate gendisk per partition.

### 24.7.5 Practical ioctl contract design

A driver ioctl is an ABI, not an internal function call. The command number should be allocated with the standard encoding macros so that the kernel and user space agree on the direction and size of the payload. A read-only command should use a direction that copies data out; a write command should copy data in; a two-way command should declare both. The driver must validate the command before touching the argument and must use `copy_from_user()` or `copy_to_user()` for every user buffer. Direct dereference of `arg` as a pointer is a bug even on x86_64, where the address looks like an ordinary 64-bit pointer, because user and kernel address spaces and fault handling are distinct.

The generic VFS commands are handled before the driver sees anything. That is why a driver should not try to implement `FIOCLEX` or `FIONBIO` itself. If a driver's `unlocked_ioctl` returns `-ENOIOCTLCMD`, `vfs_ioctl()` treats the command as unhandled; if it returns another error, that error is final. For a driver-specific command that is not recognized, `-ENOTTY` is the conventional "not a typewriter" answer for an inappropriate ioctl. The exact choice between `-ENOIOCTLCMD` and `-ENOTTY` matters when multiple layers are involved: a block driver that wants the generic block layer to try another interpretation should return `-ENOIOCTLCMD` when appropriate, while a final driver handler that owns the command space should return `-ENOTTY`.

The block layer adds another precedence rule. `blkdev_ioctl()` handles commands such as `BLKGETSIZE64` and `BLKBSZSET` before calling `blkdev_common_ioctl()`, and only then calls `disk->fops->ioctl`. A driver cannot override a generic block command by implementing the same number in its gendisk operation table. This is intentional: tools expect generic commands to behave identically across block devices. Driver-specific commands belong in ranges reserved for the driver and should be documented with the same care as sysfs attributes.

Security checks happen before dispatch. `SYSCALL_DEFINE3(ioctl)` calls `security_file_ioctl()` at `fs/ioctl.c:592`, and the block open path calls `bdev_permission()` at `block/bdev.c:827` to apply device-cgroup access checks. A driver ioctl should still perform its own capability and mode checks when a command changes device state. In particular, a command that formats media, changes firmware, or alters persistent configuration should not be reachable through a read-only descriptor just because the command payload happens to be small.

Compatibility is a separate design decision. A native x86_64 process uses `unlocked_ioctl`; a compatibility process uses `compat_ioctl`. If the command payload contains only fixed-width integers and no pointers, `compat_ptr_ioctl()` can forward safely. If it contains pointers, `long`, or structures with alignment changes, a dedicated handler is needed. The kerneldoc at `fs/ioctl.c:605-628` states this precisely. A driver that ignores compatibility until after its ABI is deployed often has to add a second command number rather than repair the first one.

### 24.7.6 Observability and debugging surfaces

Registration produces several observable surfaces, and knowing which one to inspect saves time. A character major reservation is visible through character-major listings in procfs when `CONFIG_PROC_FS` is enabled: `chrdev_show()` at `fs/char_dev.c:52` prints the major and owner name. The cdev mapping itself is not a proc file; it is a `kobj_map` consulted by `kobj_lookup()` on open. A character device that has a `struct device` also appears in sysfs and normally has a `dev` attribute containing its major and minor. The devtmpfs node is created only when `MAJOR(dev->devt)` is nonzero, as shown at `drivers/base/core.c:3728`.

A block device has a richer set of surfaces because the disk, queue, and partitions are separate objects. `proc_genhd_init()` at `block/genhd.c:1431` creates `/proc/partitions` and `/proc/diskstats` when procfs is configured. The diskstats collector at `block/genhd.c:1361` walks the partition xarray and reports major, minor, name, read and write counters, merges, sectors, time, in-flight requests, and discard and flush counters. This is the procfs view documented in `Documentation/filesystems/proc.rst`.

Under sysfs, `__add_disk()` creates a legacy link to the disk and `blk_register_queue()` creates the `queue/` kobject directory. The attributes inside `queue/` are owned by chapter 20; the point here is that their placement depends on the device-model object created during registration. Under debugfs, `blk_register_queue()` creates a directory named after `disk_name` and registers blk-mq debug files for multiqueue devices when block debug support is configured. These files are diagnostic tools, not ABI, and chapter 28 owns tracing and observability in depth.

Uevents are the dynamic counterpart. `device_add()` emits `KOBJ_ADD` after the device is in sysfs, but `__add_disk()` suppresses the disk's uevent until partitions are ready. Removal events travel through the device-model teardown path. A user-space rule that names a node should use stable attributes and `DISKSEQ` for disks rather than relying on enumeration order. The driver's role is to ensure that sysfs attributes and devtmpfs nodes are created only when the object is ready to be inspected.

A useful debugging checklist follows the registration order. If `/dev/<name>` is absent, check `devt`, the device name, and `device_add()` success. If the node exists but `open()` returns `-ENXIO`, check the cdev mapping or the block device inode lookup. If `open()` reaches the driver but later calls fail, check module ownership, queue limits, and capacity. If events are missing, check whether the disk was hidden or whether uevent suppression was cleared. Each symptom maps to one stage of the paths described above.

### 24.7.7 Common registration mistakes

The first class of mistakes is citation mistakes. `register_blkdev()` is a macro that calls `__register_blkdev()`; `blk_alloc_disk()` is a macro that calls `__blk_alloc_disk()`; `blkdev_open()` lives in `block/fops.c`, not in `block/blk-core.c`; character-device APIs live in `fs/char_dev.c` and `include/linux/cdev.h`, not in `drivers/base/core.c`; and there is no `CONFIG_CDEV`. These are not stylistic details. A reader following a wrong anchor will learn the wrong ownership model.

The second class is lifetime mistakes. Publishing a cdev before its operations are ready, freeing driver state after `cdev_del()` while files remain open, omitting `owner`, or unregistering a number range before removing the cdev all create use-after-free or module-unload hazards. On the block side, setting capacity after publication, setting fixed major and minor fields in a new driver, freeing a tag set before `put_disk()`, or ignoring the return value of `device_add_disk()` produces equally subtle failures.

The third class is scope mistakes. This chapter does not need to explain how a request is dispatched, how a scheduler is chosen, how a folio is dirtied, how a bus probe matches hardware, or how an IOMMU maps a buffer. A driver walkthrough that starts explaining those topics has crossed an ownership boundary and should link to chapters 20, 19, 23, and 25 instead. The registration chapter should answer only: which number is used, which object is published, which operation table is reached, and which references keep the driver alive.

### 24.7.8 Comparing the two open paths side by side

It is tempting to summarize both node types as "the VFS calls the driver's open method," but that hides the structural difference. A character device has one registration object, the `struct cdev`, that maps a `dev_t` range to a `struct file_operations` table. The generic character operations exist only to perform that substitution. After `replace_fops()` in `chrdev_open()`, the file no longer uses the generic table. The driver's `open` receives the inode and file that user space opened, and the driver is responsible for whatever state the file carries.

A block device has two operation layers that coexist. `def_blk_fops` remains attached to every block file, providing read, write, polling, mapping, ioctl, and miscellaneous methods that are common to all block devices. The driver's `struct block_device_operations` supplies narrower hooks: `open`, `release`, `submit_bio` or a queue with `mq_ops`, `ioctl`, geometry, events, and a few capability callbacks. The block open path consults the gendisk table at specific points rather than replacing the file table. This is why a block driver cannot define arbitrary `read` and `write` methods: reads and writes are interpreted by the generic block layer as operations on a `struct block_device` and ultimately as bios.

The holder model also differs. A character driver may use `file->private_data` however it likes, but the cdev core uses module and kobject references to keep the dispatch object alive. A block driver can pass a holder through `bdev_open()`; in `blkdev_open()` the file itself is the holder for `O_EXCL`. The holder is stored in `file->private_data` at `block/bdev.c:1036`. `bdev_release()` later uses it to end the claim. This is why a block driver must not overwrite `file->private_data` for its own purposes in `open`. A character driver has no equivalent core-imposed holder convention and can use that field freely.

The mapping difference is equally important. `file->f_mapping` is set to `bdev->bd_mapping` at `block/bdev.c:1034`, which connects the file to the block device's address space and the writeback machinery described in chapter 19. A character driver normally leaves mapping behavior alone unless it intentionally implements a device that needs page-cache-like behavior. Treating a character node as if it had a block mapping leads to incorrect caching and invalidation behavior.

The lookup difference explains the error codes. A character open with no cdev mapping returns `-ENXIO` from `chrdev_open()`. A block open with no block-device inode also returns `-ENXIO`, but from `blkdev_open()` after `blkdev_get_no_open()` fails. In both cases the special file may exist while the kernel object behind it is absent: a stale node after module removal or a manually created node with no driver. A driver that returns a different error for this condition makes userspace diagnostics harder without adding useful information.

The ioctl difference follows from the same layering. A character driver sees the command after the VFS generic commands; a block driver sees it after both VFS generic commands and block generic commands. A command that is meaningful only to a disk controller belongs in the gendisk `ioctl` callback. A command that is meaningful to a character protocol device belongs in the file operations table installed through the cdev. Mixing the two by trying to register a cdev for a disk's whole-device number would create two competing interpretations of the same `dev_t`.

### 24.7.9 Hidden disks, removable media, and partition timing

Some gendisk instances are not meant to have a user-visible node. `GENHD_FL_HIDDEN` marks such a disk. `__add_disk()` at `block/genhd.c:427` assigns `devt` only when `GENHD_FL_HIDDEN` is clear (lines 497-498), and `add_disk_final()` skips the device node, partition scan, and uevent for a hidden disk. Hidden disks are used by stacking and multipath components that own block devices internally but should not appear as independent disks. They still have a queue and still participate in the block layer; what is suppressed is the presentation path described in this chapter.

The behavior is different from a disk with no media. A removable disk can have a visible `devt` and capacity zero, or capacity that changes after media insertion. `add_disk_final()` only sets `GD_NEED_PART_SCAN` and scans partitions when `get_capacity(disk)` is nonzero. Later capacity changes use the block layer's notification and rescan paths, not cdev registration. The driver's `open` callback can return `-ENOMEDIUM`; `blkdev_get_whole()` reacts by calling `bdev_disk_changed()` when `GD_NEED_PART_SCAN` is set, so a stale partition table is discarded rather than left behind.

Partition timing is a registration concern because the block core opens the whole disk during scanning. `add_disk_final()` calls `disk_scan_partitions()` before emitting the add uevent. That means the driver's `open` and `release` callbacks may run during registration, before `device_add_disk()` returns to the probe function. A driver that assumes its `open` callback can only happen after probe has completed is wrong. State needed by `open` must be initialized before `device_add_disk()`, and any probe-time lock held across that call must not be re-taken by `open`.

Partitions themselves are not registered as separate gendisks. They are additional `struct block_device` objects in `disk->part_tbl`, each with a `devt` derived from the disk's major and a partition minor. The `struct gendisk` remains the driver-facing object. Opening a partition follows the same `blkdev_open()` path and then selects `blkdev_get_part()`, which first calls `blkdev_get_whole()` and then increments the partition's opener count. This is why the driver sees one `open` callback for a partition and why closing the last partition can still leave the whole disk open.

The extended device-number allocation in `__add_disk()` also matters here. Because a modern disk receives `BLOCK_EXT_MAJOR` and an allocated minor instead of a traditional major and fixed minor range, partition minors are not required to fit the old 64-partition convention. `DISK_MAX_PARTS` limits a driver that explicitly requests a major and minor range to 256 partitions, but the extended path uses the wider minor space. A driver should not encode assumptions about partition count in its own tables; it should use the xarray and block helpers that already handle the extended range.

These details reinforce the chapter's ownership boundary. Volumes, filesystem recognition, and mount behavior belong to chapters 21 and 18. Scheduling and request construction belong to chapter 20. What belongs here is the fact that the block core publishes a disk, may scan partitions during publication, creates nodes and events at defined points, and gives the driver a single operation table that is consulted throughout the disk's lifetime.

### 24.7.10 Canonical names handed forward

Chapter 30 discusses development guidance and module mechanics; it needs stable names rather than paraphrases. The character-side names are `alloc_chrdev_region()` for dynamic number allocation, `register_chrdev_region()` for an assigned range, `unregister_chrdev_region()` for releasing that range, `cdev_init()` for an embedded cdev, `cdev_alloc()` for a dynamic cdev, `cdev_add()` for publishing a dispatch object, `cdev_del()` for removing it from lookup, `cdev_device_add()` for the combined cdev-plus-device path, and `cdev_device_del()` for its inverse. The names to avoid as recommendations are the old whole-major convenience helper and any invented configuration symbol; the compatibility helper exists, but it is not the modern pattern.

The block-side names are `register_blkdev()` as the macro entry point, `__register_blkdev()` as its implementation, `unregister_blkdev()` for the major-name table, `blk_alloc_disk()` as the allocation macro, `__blk_alloc_disk()` as its implementation, `device_add_disk()` and `add_disk()` for publication, `blk_register_queue()` for queue sysfs setup, `del_gendisk()` for removal, and `put_disk()` for dropping the gendisk reference. The generic open entry point is `blkdev_open()` in `block/fops.c`. The ioctl names are `do_vfs_ioctl()` for common VFS commands, `vfs_ioctl()` for file-level dispatch, and the `unlocked_ioctl` and `compat_ioctl` fields.

These names form a concise checklist for a patch review. A character driver patch should show a number range, a cdev, a file-operations table with an owner, a device object if devtmpfs should create the node, and a teardown path that removes the cdev before releasing the number. A block driver patch should show queue limits, a gendisk, a `struct block_device_operations` table with an owner, a checked call to `device_add_disk()` or `add_disk()`, and a teardown path using `del_gendisk()` and `put_disk()`. If a patch also claims a fixed major, it should explain why the extended allocation path is unsuitable. If it uses a legacy autoload callback, it should acknowledge the deprecation warning and the `CONFIG_BLOCK_LEGACY_AUTOLOAD` state.

Keeping this checklist in one place prevents the same mistakes from being rediscovered in later chapters. It also gives a reader a map back to the owning chapters: module ownership details go to [30-modules-and-livepatch.md](30-modules-and-livepatch.md), queue details go to [20-block-layer.md](20-block-layer.md), and device-model details go to [23-device-model-and-drivers.md](23-device-model-and-drivers.md).

## 24.8 Interactions with other subsystems

[23-device-model-and-drivers.md](23-device-model-and-drivers.md) supplies the `struct device`, `devt`, class, sysfs, and uevent vocabulary. This chapter consumes that vocabulary and does not re-explain `device_add()`, kobject lifetime, or bus binding. [20-block-layer.md](20-block-layer.md) supplies the request queue, limits, tag set, and dispatch model; this chapter explains where the gendisk is attached to that queue and how the node is opened, not how a request is scheduled. [18-virtual-filesystem.md](18-virtual-filesystem.md) owns the file and inode objects, including the reason a special inode carries `i_rdev` and `def_chr_fops` or `def_blk_fops`. [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md) owns the mapping installed by `bdev_open()` and the writeback path that later produces bios. [25-iommu-and-dma.md](25-iommu-and-dma.md) owns the DMA setup a real device driver may call from probe; registration alone does not map memory. [30-modules-and-livepatch.md](30-modules-and-livepatch.md) owns the module references taken by `fops_get()`, `cdev_get()`, `fops_put()`, and `try_module_get()`. [28-tracing-and-observability.md](28-tracing-and-observability.md) consumes block and device events as tracing inputs; this chapter stops at event generation and sysfs exposure.

The chapter also deliberately avoids two misleading cross-links. It does not point to a character-device configuration symbol, because none exists. It does not point to a dedicated chapter-owned `cdev.rst` or `blk.rst` in this tree, because those files do not exist here; the source headers and the documented paths listed below are the authoritative references.

## 24.9 Configuration summary

The table records the exact symbols and states used in this chapter. States combine the defconfig with Kconfig defaults where the defconfig has no literal line.

| Symbol | Reference state | Evidence and consequence |
|---|---|---|
| `CONFIG_DEVTMPFS` | `=y` | `arch/x86/configs/x86_64_defconfig:129`. `device_add()` with a nonzero `devt` creates a node through `devtmpfs_create_node()`. |
| `CONFIG_DEVTMPFS_MOUNT` | `=y` | `arch/x86/configs/x86_64_defconfig:130`. `/dev` is mounted early, so created nodes are immediately usable. |
| `CONFIG_BLOCK` | enabled by `default y` | `block/Kconfig:4-7`; no literal defconfig line. The block registration and open paths are compiled. |
| `CONFIG_BLOCK_LEGACY_AUTOLOAD` | enabled by `default y` | `block/Kconfig:29-31`; no literal defconfig line. Legacy probe callbacks and node-triggered module autoload are compiled but marked deprecated. |
| `CONFIG_PROC_FS` | enabled by `default y` | `fs/proc/Kconfig:2-4`; no literal defconfig line. `/proc/devices`, `/proc/partitions`, and `/proc/diskstats` are available. |
| `CONFIG_BLK_DEBUG_FS` | enabled by `default y` with `depends on DEBUG_FS` | `block/Kconfig:173-176`, `depends on DEBUG_FS` defined at `lib/Kconfig.debug:713-714`; no literal defconfig line. The queue debugfs directory described in the registration path is present because `CONFIG_BLK_DEV_IO_TRACE=y` at `arch/x86/configs/x86_64_defconfig:269` selects `CONFIG_DEBUG_FS`. |

Two traps are worth naming. A missing defconfig line does not mean a feature is disabled: both `CONFIG_BLOCK` and `CONFIG_BLOCK_LEGACY_AUTOLOAD` are enabled by Kconfig defaults. Conversely, a familiar subsystem name does not guarantee a switch: there is no `CONFIG_CDEV` symbol, and character-device registration is described through `include/linux/cdev.h` and `fs/char_dev.c` instead.

## 24.10 Further reading

- `Documentation/admin-guide/devices.rst` — assigned major and minor numbers and the procedure for obtaining them.
- `Documentation/driver-api/driver-model/devres.rst` — managed resources used by real drivers around the registration calls described here.
- `Documentation/block/blk-mq.rst` — multiqueue queue setup and the driver boundary owned by chapter 20.
- `Documentation/ABI/stable/sysfs-block` — stable sysfs attributes exposed by the gendisk and queue paths.
- `Documentation/filesystems/proc.rst` — `/proc` interfaces that expose character majors, partitions, and disk statistics.
- `include/linux/cdev.h` and `fs/char_dev.c` — the character-device definitions and implementation, in place of a nonexistent dedicated guide in this tree.
- `include/linux/blkdev.h`, `block/genhd.c`, `block/fops.c`, and `block/ioctl.c` — the block registration, open, and ioctl implementation anchors.
