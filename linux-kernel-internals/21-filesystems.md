# Chapter 21: Filesystems

This chapter gives a source-verified, code-level account of six concrete filesystems on x86-64 in Linux 6.18. It explains how each one turns the generic objects of [18-virtual-filesystem.md](18-virtual-filesystem.md) into its own on-disk and in-core structures, how its `fill_super` entry point builds a live mount from a parsed `struct fs_context`, and how it hands dirty folios to the writeback stream of [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md) and bios to the block layer of [20-block-layer.md](20-block-layer.md). It owns filesystem-specific structures and mount-time glue, and it defines the canonical filesystem names that [22-file-io-and-io-uring.md](22-file-io-and-io-uring.md) and [26-namespaces-and-cgroups.md](26-namespaces-and-cgroups.md) consume. This chapter implements its own material and consumes C7 via [Chapter 18, Virtual filesystem](18-virtual-filesystem.md).

Validated against: Linux 6.18.x (x86_64)

## 21.1 Why filesystems exist

### 21.1.1 The layer between VFS and storage

The virtual filesystem layer supplies one set of objects — superblocks, inodes, dentries, files, mounts — and one set of operations tables through which user code reaches storage. It deliberately does not say how a byte range maps to a sector, how free space is found, how a crash is recovered, or how a name is represented on disk. Those decisions belong to a concrete filesystem. A filesystem is the implementation behind the VFS interface: it fills in the operation tables that chapter 18 describes, it allocates and initializes the private state that hangs off `s_fs_info`, and it provides the `fill_super` callback that VFS invokes when a mount is being constructed. Everything above that boundary sees only the generic objects; everything below it sees block device sectors, in-memory pages, a userspace protocol, or another mounted tree.

> **Concept anchor (C7):** At the operating-system level, the file abstraction turns devices into named byte streams reached through a common namespace, and caching and writeback reconcile memory speed with storage persistence; a filesystem is the implementation that fills in this abstraction for a particular on-disk or in-memory format. The kernel must define one stable set of generic objects and operations of superblocks, inodes, dentries, files, and their operation tables, so generic code can reach many storage models through the same function pointers, while each concrete filesystem supplies the private state and policy behind those slots. Chapter 18 owns that object graph and the mount API; see [Chapter 18, Virtual filesystem](18-virtual-filesystem.md). This chapter starts where the abstraction is already in place: it takes the VFS objects as given, allocates the private structures that hang from them, and fills the operation tables, without re-deriving pathname lookup or the generic VFS lifecycle.

This division of labor is why the six filesystems in this chapter look so different from one another while presenting the same face to the rest of the kernel. ext4, XFS, and btrfs are block-backed filesystems: they lay metadata and data out on a `struct block_device`, maintain persistent free-space structures, and use a journal or a copy-on-write scheme to survive crashes. tmpfs is memory-backed: its files live in the page cache and swap space, and it never submits a block I/O request. FUSE is a protocol: the kernel side holds a request queue and a connection object while a userspace daemon implements the actual namespace. overlayfs is a stacker: it owns no storage of its own but combines one writable upper tree with one or more read-only lower trees. A single VFS operation, such as `lookup` or `write_iter`, reaches each of these through the same operation-table slot even though the work performed underneath is unrelated.

The value of studying them together is that the shared skeleton becomes visible. Every one of them allocates a private structure, stores it in `s_fs_info`, sets `s_op` to its own `struct super_operations`, creates a root dentry, and returns zero from its fill function. The differences are exactly the parts that the VFS intentionally abstracts away. Once the skeleton is understood, learning a seventh filesystem is a matter of reading its on-disk format and its private structure rather than relearning mount plumbing.

### 21.1.2 Six concrete filesystems, five storage models

The six filesystems were chosen because they span the design space rather than because they are similar. ext4 is the default block filesystem in the reference build and the one most readers will mount first. XFS is a extent-based, allocation-group filesystem with an intent log and aggressive use of btrees. btrfs is a copy-on-write filesystem that treats checksums, RAID, and subvolumes as first-class structures. tmpfs shows what a filesystem looks like when there is no block device at all. FUSE shows what happens when the implementation lives outside the kernel. overlayfs shows how a filesystem can be built entirely out of relationships between other filesystems.

It is worth stating plainly what this chapter does not cover. It does not re-derive the VFS object graph, dentry and inode caching, pathname lookup, or the new mount API; those are owned by [18-virtual-filesystem.md](18-virtual-filesystem.md). It does not re-explain folios, readahead, dirty tracking, or the flusher workqueue; those are owned by [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md). It does not describe how a `struct bio` is turned into a request and dispatched; that is owned by [20-block-layer.md](20-block-layer.md). The mapping from a file offset to a block, and the `iomap` interface through which a filesystem performs that mapping, belongs to [22-file-io-and-io-uring.md](22-file-io-and-io-uring.md); this chapter states only the consumer relationship. Mount namespaces and user namespaces, which affect how these filesystems are mounted and how identifiers are interpreted, belong to [26-namespaces-and-cgroups.md](26-namespaces-and-cgroups.md). Keeping these boundaries explicit prevents the same mechanism from being described twice with subtly different claims.

### 21.1.3 Reference build and scope

The source of truth is the Linux 6.18 source tree. The reference configuration is the upstream `arch/x86/configs/x86_64_defconfig`, not a distribution configuration, and configuration-dependent behavior is labeled with the exact `CONFIG_*` symbol and its state in that build. Four facts should be fixed in the reader's mind before the details follow.

First, `CONFIG_EXT4_FS` is `=y` at `arch/x86/configs/x86_64_defconfig:233`, so ext4 is not merely present in the source tree; it is built into the reference kernel and is the filesystem the reader will encounter by default. Second, `CONFIG_XFS_FS` is NOT SET in the reference build. It is a defaultless tristate with no defconfig line, and no other symbol selects it. Third, `CONFIG_BTRFS_FS` is similarly NOT SET: it is a defaultless tristate absent from the defconfig with no select chain. Fourth, `CONFIG_FUSE_FS` and `CONFIG_OVERLAY_FS` are both NOT SET for the same reason. The XFS, btrfs, FUSE, and overlayfs sections therefore describe code that exists in the source tree but is not compiled by the reference build; every claim about their behavior is a claim about what the code does when the corresponding symbol is enabled, not a claim that the symbol is enabled here.

tmpfs requires more care than the others because its config state cannot be read from a single defconfig line. `CONFIG_TMPFS` is enabled in the reference build, but the literal token does not appear as an assignment in `arch/x86/configs/x86_64_defconfig`. The reason is a select chain: `CONFIG_DRM_I915=y` at `arch/x86/configs/x86_64_defconfig:194` selects both `SHMEM` and `TMPFS` at `drivers/gpu/drm/i915/Kconfig:11-12`, and `CONFIG_SHMEM` has `default y` at `init/Kconfig:1818-1820`. It would be wrong to describe tmpfs as absent from the reference build because no defconfig line names it. The correct statement is that `CONFIG_TMPFS` is enabled through the i915 select chain, and that the kernel-mode shared-memory backing store lives in the same `mm/shmem.c` implementation.

A final structural fact matters for how the rest of the chapter is read. A filesystem is not a single function. It is a `struct file_system_type` registration, a set of `struct fs_context` parameter specifications, a `fill_super` callback that VFS calls once per mount, and a large collection of operation tables that VFS calls for the lifetime of the mount. The mount-time path is where the on-disk format is validated and the in-core structures are created; the operation tables are where those structures are used. This chapter covers both, but it organizes the material around the structures first and the control flow second, because the control flow is much easier to follow once the objects it allocates have names.

## 21.2 Key data structures

### 21.2.1 The VFS superblock and the private-data pointer

The canonical anchor for every filesystem is `struct super_block`, declared at `include/linux/fs.h:1445`. It is the object that VFS owns and the filesystem borrows. Its leading fields are generic: `s_list` links it into the global superblock list, `s_dev` identifies the device, `s_blocksize_bits` and `s_blocksize` record the logical block geometry, `s_maxbytes` caps file sizes, and `s_type` points back to the `struct file_system_type` that created it. `s_op` holds the filesystem's `struct super_operations`, `s_dquot` and `s_qcop` hold quota state, `s_export_op` supports NFS export, and `s_xattr` lists extended-attribute handlers. `s_flags`, `s_iflags`, and `s_magic` carry mount flags, internal flags, and the filesystem magic number. `s_root` is the root dentry, `s_umount` is the semaphore that serializes unmount, and `s_count` and `s_active` track references.

The field that matters most for this chapter is `s_fs_info`, declared at `include/linux/fs.h:1495` as a `void *` with the comment "Filesystem private info". VFS does not interpret it. Each filesystem casts it to its own private structure: ext4 to `struct ext4_sb_info`, XFS to `struct xfs_mount`, btrfs to `struct btrfs_fs_info`, tmpfs to `struct shmem_sb_info`, FUSE to a connection-bearing structure reached through `get_fuse_conn_super()`, and overlayfs to `struct ovl_fs`. This single pointer is the boundary between the generic layer and the concrete filesystem. Chapter 18 explains the lifecycle of the superblock itself; this chapter explains what hangs off the pointer and who fills it in.

Two other generic fields are worth noting because every filesystem in this chapter touches them during mount. `s_bdev` and `s_bdev_file` at `include/linux/fs.h:1480-1481` hold the backing block device for the block-backed filesystems and are null for tmpfs, FUSE, and overlayfs. `s_bdi` at `include/linux/fs.h:1482` is the backing device info used by writeback, and `s_wb_err` at `include/linux/fs.h:1550` is the per-superblock error sequence used by `syncfs`. The pattern repeats: VFS provides slots, and the filesystem decides which ones to populate. `sb_min_blocksize()` is typically called by a block-backed filesystem to fix the block geometry before any metadata is read, and `super_setup_bdi()` initializes the writeback bookkeeping that chapter 19 consumes.

### 21.2.2 ext4 on-disk and in-core

ext4 has two superblock structures with similar names and very different roles. `struct ext4_super_block`, declared at `fs/ext4/ext4.h:1326`, is the on-disk format. Its fields are little-endian: `s_inodes_count`, `s_blocks_count_lo`, `s_free_blocks_count_lo`, and `s_free_inodes_count` at offsets `0x00` through `0x10` give the basic capacity and free-space counts; `s_log_block_size` encodes block size as a power of two; `s_blocks_per_group` and `s_inodes_per_group` describe the block-group geometry; `s_magic` at `0x38` is the signature; `s_state` and `s_errors` record filesystem state and error policy. The dynamic-revision fields begin at `0x50`: `s_first_ino`, `s_inode_size`, `s_desc_size`, and the three feature masks `s_feature_compat`, `s_feature_incompat`, and `s_feature_ro_compat`. The comment at `fs/ext4/ext4.h:1352-1364` states the rule explicitly: an unknown incompatible feature bit makes the kernel refuse to mount, while e2fsck is stricter and refuses on an unknown bit in either compatible or incompatible set. The 64-bit extension fields `s_blocks_count_hi`, `s_r_blocks_count_hi`, and `s_free_blocks_count_hi` at `0x150` are valid only when the `EXT4_FEATURE_INCOMPAT_64BIT` feature is set. Journaling fields `s_journal_uuid`, `s_journal_inum`, and `s_journal_dev` are valid when `EXT4_FEATURE_COMPAT_HAS_JOURNAL` is set. This structure is read from disk, byte-swapped as needed, and then largely left alone; it is a description of persistent state, not a working set of counters.

`struct ext4_sb_info`, declared at `fs/ext4/ext4.h:1519`, is the in-core counterpart. It is what `s_fs_info` actually points to. Its first group of fields converts the on-disk geometry into values convenient for arithmetic: `s_desc_size`, `s_inodes_per_block`, `s_blocks_per_group`, `s_clusters_per_group`, `s_inodes_per_group`, `s_itb_per_group`, `s_gdb_count`, `s_desc_per_block`, and `s_groups_count`. It holds `s_sbh`, a `struct buffer_head` for the superblock itself, and `s_es`, a pointer to the on-disk `struct ext4_super_block` inside that buffer. `s_group_desc` is an RCU-protected array of buffer heads for the group descriptor table. Mount options live in `s_mount_opt`, `s_mount_opt2`, `s_mount_flags`, and their default counterparts. `s_sb_block` records where the superblock was found. `s_journal` points at the JBD2 journal, `s_orphan` and `s_orphan_info` track orphaned inodes, `s_commit_interval` and `s_max_batch_time` tune journal commits, and `s_blockgroup_lock` plus the `struct ext4_group_info` array implement the buddy allocator that handles block allocation within a group. Per-CPU counters `s_freeclusters_counter`, `s_freeinodes_counter`, `s_dirs_counter`, and `s_dirtyclusters_counter` avoid a global lock on the hot free-space path. The structure also points back to the VFS object through `s_sb`, a `struct super_block` pointer.

The relationship between the two structures is worth stating precisely because it is the prototype for the other filesystems. The on-disk structure is authoritative and persistent; it is read once at mount and updated on clean unmount and on specific transactional events. The in-core structure is derived and ephemeral; it is rebuilt at every mount, holds cached and computed values, and is discarded at unmount. The in-core structure contains a pointer to the on-disk structure, but not the reverse. When a filesystem is running, almost every decision uses the in-core structure; the on-disk structure matters at mount, at journal recovery, and when a feature bit must be checked against the kernel's capability table.

### 21.2.3 XFS on-disk and in-core

XFS follows the same pattern with different names. The on-disk superblock is `struct xfs_sb`, defined as a typedef at `fs/xfs/libxfs/xfs_format.h:95` and named `xfs_sb_t` at line 187. Its first field `sb_magicnum` is the magic, `sb_blocksize` gives the logical block size, and `sb_dblocks` and `sb_rblocks` give data and realtime block counts. `sb_agblocks` and `sb_agcount` describe the allocation-group geometry: an XFS filesystem is divided into independent allocation groups, each of which can be managed with its own locks and btrees. `sb_rootino` is the root inode number, `sb_logstart` locates an internal log, and `sb_uuid` is the user-visible filesystem identifier. `sb_inodesize` and `sb_inopblock` encode inode geometry. The contiguous statistics block at `0x38` — `sb_icount`, `sb_ifree`, `sb_fdblocks`, and `sb_frextents` — is marked with a comment at `fs/xfs/libxfs/xfs_format.h:125-135` warning that the fields must remain contiguous because `xfs_trans_apply_sb_deltas()` depends on the layout. The version-5 portion beginning at line 162 adds `sb_features_compat`, `sb_features_ro_compat`, `sb_features_incompat`, and `sb_features_log_incompat`, followed by `sb_crc`, `sb_meta_uuid`, and realtime-group fields `sb_rgcount` and `sb_rgextents`. The CRC and metadata UUID are what let XFS verify metadata blocks and detect a device that was replayed to an older state.

The in-core structure is `struct xfs_mount`, a typedef at `fs/xfs/xfs_mount.h:153`. It embeds a copy of the on-disk superblock as `m_sb`, points back to the VFS superblock with `m_super`, and holds `m_sb_bp`, a `struct xfs_buf` for the superblock buffer. `m_ail` is the active-item list of the log, `m_log` is the `struct xlog` that represents the journal, and `m_rootip` is the root `struct xfs_inode`. Three `struct xfs_buftarg` pointers — `m_ddev_targp`, `m_logdev_targp`, and `m_rtdev_targp` — separate the data device, the external log device, and the realtime device, which is how XFS supports a filesystem spread across multiple block devices. `m_dir_geo` and `m_attr_geo` are `struct xfs_da_geometry` objects for directory and attribute blocks. Derived geometry is cached in `m_bsize`, `m_blkbit_log`, `m_agno_log`, and the `m_alloc_mxr`, `m_bmap_dmxr`, `m_rmap_mxr`, and `m_refc_mxr` arrays that give the maximum btree record counts for allocation, block mapping, reverse mapping, and refcount btrees. `m_features` is a 64-bit mask of active filesystem features, and `m_opstate` holds dynamic state flags. A set of workqueues — `m_buf_workqueue`, `m_unwritten_workqueue`, `m_reclaim_workqueue`, `m_sync_workqueue`, `m_blockgc_wq`, and `m_inodegc_wq` — plus the per-CPU `m_inodegc` show that XFS does a substantial amount of deferred work outside the calling process.

The XFS naming convention is worth internalizing: `sb_` prefixes on-disk superblock fields, `m_` prefixes mount-level in-core fields, and `xfs_` prefixes types and functions. Once that is known, a symbol's location in the design is usually obvious from its name.

### 21.2.4 btrfs on-disk and in-core

btrfs is a copy-on-write filesystem, and its on-disk superblock reflects that. `struct btrfs_super_block`, declared at `include/uapi/linux/btrfs_tree.h:667`, begins with fields that must match `struct btrfs_header`: `csum`, `fsid`, `bytenr`, and `flags`. `magic` identifies the filesystem and `generation` records the transaction generation in which the superblock was written. `root`, `chunk_root`, and `log_root` are the logical addresses of the primary tree roots. The comment at `include/uapi/linux/btrfs_tree.h:683-688` notes that `log_root_transid` has never been used and is marked deprecated; the kernel always uses `generation + 1` to find the log tree root. Capacity fields include `total_bytes`, `bytes_used`, `num_devices`, `sectorsize`, `nodesize`, and `stripesize`. The three feature masks `compat_flags`, `compat_ro_flags`, and `incompat_flags` parallel the ext4 and XFS feature sets, and `csum_type` selects the checksum algorithm. A `struct btrfs_dev_item` describes the device that holds this superblock, `sys_chunk_array` carries the initial chunk map so the filesystem can be mounted before the chunk tree is read, and `super_roots` is an array of `struct btrfs_root_backup` providing backup superblock copies. The structure is packed and padded to 4096 bytes.

The in-core structure is `struct btrfs_fs_info`, declared at `fs/btrfs/fs.h:442`. Its first group of fields is a set of `struct btrfs_root` pointers: `tree_root`, `chunk_root`, `dev_root`, `fs_root`, `quota_root`, `uuid_root`, `data_reloc_root`, `block_group_root`, `stripe_root`, and `log_root_tree`. Each is the in-memory handle for a distinct btree. `global_root_tree` is an rb-tree of global roots guarded by `global_root_lock`, and `fs_roots_radix` tracks all roots in a radix tree. The block-group cache is `block_group_cache_tree`, guarded by `block_group_cache_lock`. `mapping_tree` is the logical-to-physical extent mapping guarded by `mapping_tree_lock`. A set of `struct btrfs_block_rsv` objects — `global_block_rsv`, `trans_block_rsv`, `chunk_block_rsv`, `delayed_block_rsv`, `delayed_refs_rsv`, and `treelog_rsv` — reserve space for metadata before a transaction begins, which is how btrfs guarantees that a metadata update can complete without deadlocking on space accounting. `generation`, `last_trans_committed`, and `last_reloc_trans` track transaction progress; the comments at `fs/btrfs/fs.h:497-514` explain that these fields must be read and written through helper functions because of the transaction life cycle. `mount_opt` records mount options, and `compr_wsm`, `compress_type`, and `compress_level` hold compression state.

The design lesson is that btrfs's in-core structure is a directory of trees, not a single cache of counters. Because the filesystem is copy-on-write, a consistent view of the filesystem at a given generation is a set of tree roots, and `struct btrfs_fs_info` is where those roots are collected.

### 21.2.5 tmpfs in-core

tmpfs has no on-disk superblock, because it has no disk. The shared-memory implementation in `mm/shmem.c` supplies both the internal shmem filesystem used by System V shared memory and the user-visible tmpfs filesystem. Its in-core superblock is `struct shmem_sb_info`, declared at `include/linux/shmem_fs.h:59`. `max_blocks` and `used_blocks`, a `struct percpu_counter`, enforce the size limit; `max_inodes` and `free_ispace` do the same for inode allocation. `stat_lock` is a `raw_spinlock_t` that serializes changes to those counters. `mode`, `uid`, and `gid` record the mount-time ownership and permissions of the root directory, and `huge` records whether huge pages should be attempted. `full_inums` selects between 32-bit and 64-bit inode numbers, `noswap` records whether the instance ignores reclaim and swap requests, and `next_ino` plus the per-CPU `ino_batch` allocate inode numbers without a global lock. `mpol` is a `struct mempolicy *` giving the default memory policy for mappings, and `shrinklist`, `shrinklist_len`, and `shrinklist_lock` track inodes eligible for shrinking. `qlimits` carries quota limits.

The per-file counterpart is `struct shmem_inode_info`, also in `include/linux/shmem_fs.h`, and the `SHMEM_I()` helper at line 80 converts a generic `struct inode` to it with `container_of`. The important structural fact is that tmpfs file contents are not stored in a private backing structure at all: they live in the page cache, represented by the same `struct address_space` that chapter 19 describes. When memory pressure or an explicit `shmem_writeout()` call moves a page out, it goes to swap rather than to a block device. This is why tmpfs can be described as a filesystem whose backing store is the memory-management subsystem.

### 21.2.6 FUSE in-core

FUSE inverts the usual relationship: the kernel holds the connection and the request machinery, while a userspace daemon holds the namespace. The central in-core object is `struct fuse_conn`, declared at `fs/fuse/fuse_i.h:632`. `lock` is a spinlock protecting the structure, `count` is a refcount, `dev_count` counts `struct fuse_dev` objects, and `epoch` identifies the current generation of dentries. `user_id` and `group_id` record the mount owner, `pid_ns` and `user_ns` record the namespaces in which the mount was created, and `max_read`, `max_write`, `max_pages`, and `max_pages_limit` bound request sizes negotiated at INIT time. `iq` is a `struct fuse_iqueue`, the input queue through which requests reach the daemon. `khctr` allocates unique kernel file handles, and `polled_files` is an rb-tree of files waiting for poll events. `max_background`, `congestion_threshold`, `num_background`, and `active_background` implement background-request throttling, with `bg_queue` and `bg_lock` protecting the set-aside list. `initialized` records whether the INIT reply has arrived, `blocked` records whether the connection is suspended, and `blocked_waitq` is the wait queue for blocked connections.

A mount also has a `struct fuse_mount` and a `struct fuse_dev`; the latter is the object associated with an open `/dev/fuse` file descriptor and is what `fuse_dev_open()` prepares. The helper `get_fuse_conn_super()` at `fs/fuse/fuse_i.h:1034` retrieves the connection from a `struct super_block`, and `get_fuse_conn()` at line 1044 retrieves it from a `struct inode`. `fuse_fill_super()` validates that the supplied file really has the `fuse_dev_operations` file operations and that the opening process's user namespace matches the superblock's user namespace, which is how the kernel prevents a process from attaching a connection opened in another namespace. Request and reply payloads use `struct fuse_req`, `struct fuse_attr`, and `struct fuse_init_out`, all defined in the FUSE headers. The structural point is that `struct fuse_conn` is a connection, not a storage description: it says how to talk to a daemon, not where blocks live.

### 21.2.7 overlayfs in-core

overlayfs stacks directories rather than managing devices. Its in-core superblock is `struct ovl_fs`, declared at `fs/overlayfs/ovl_entry.h:58`. `numlayer` counts layers including the upper layer, `numfs` counts distinct underlying filesystems, and `numdatalayer` counts data-only lower layers. `layers` is an array of `struct ovl_layer`, and `fs` is an array of `struct ovl_sb` describing the underlying superblocks. `workbasedir` is the path given by the `workdir=` option and `workdir` is the `work` or `index` directory beneath it. `namelen` records the shortest name length among the layers, and `config` is a `struct ovl_config` holding the parsed options. `creator_cred` records the credentials of the process that forced superblock instantiation. Flags `tmpfile`, `noxattr`, `nofh`, `upperdir_locked`, and `workdir_locked` record capabilities and lock state; `casefold` records case-insensitive mode. `xino_mode` selects how non-persistent inode numbers are encoded, and `last_ino` allocates them. `whiteout` and `no_shared_whiteout` manage the shared whiteout cache, with `whiteout_lock` guarding it. `errseq` is an `errseq_t` used for read-only snapshots of the upper superblock on volatile mounts. The `OVL_FS()` helper at `fs/overlayfs/ovl_entry.h:115` casts `sb->s_fs_info` to `struct ovl_fs *`, with a warning under `CONFIG_OVERLAY_FS_DEBUG` if the superblock type is wrong.

The per-dentry counterpart is `struct ovl_entry`, whose lower stack is an array of `struct ovl_path`. The helpers `ovl_numlower()`, `ovl_lowerstack()`, `ovl_lowerpath()`, and `ovl_lowerdata()` at `fs/overlayfs/ovl_entry.h:128-146` decode that stack. The structural point is that an overlayfs dentry is a short array of references into other filesystems' dentries, and `struct ovl_fs` is the registry of the layers those references point into.

### 21.2.8 On-disk-to-in-core mapping diagram

The figure below collects the six mappings in one view. Each filesystem reads or negotiates a persistent or external description on the left, allocates a private in-core structure in the middle, and attaches it to the VFS superblock on the right. tmpfs and overlayfs have no on-disk superblock of their own, which is why their left-hand boxes describe mount options and underlying trees instead.

```mermaid
flowchart LR
    subgraph ext4["ext4"]
        E1["struct ext4_super_block<br/>fs/ext4/ext4.h:1326"]
        E2["struct ext4_sb_info<br/>fs/ext4/ext4.h:1519"]
        E1 -->|"read + byte-swap"| E2
    end
    subgraph xfs["XFS"]
        X1["struct xfs_sb<br/>fs/xfs/libxfs/xfs_format.h:95"]
        X2["struct xfs_mount<br/>fs/xfs/xfs_mount.h:153"]
        X1 -->|"xfs_readsb + derived geometry"| X2
    end
    subgraph btrfs["btrfs"]
        B1["struct btrfs_super_block<br/>include/uapi/linux/btrfs_tree.h:667"]
        B2["struct btrfs_fs_info<br/>fs/btrfs/fs.h:442"]
        B1 -->|"open_ctree + tree roots"| B2
    end
    subgraph tmpfs["tmpfs"]
        T1["mount options<br/>no on-disk superblock"]
        T2["struct shmem_sb_info<br/>include/linux/shmem_fs.h:59"]
        T1 -->|"shmem_fill_super"| T2
    end
    subgraph fuse["FUSE"]
        F1["INIT negotiation<br/>struct fuse_init_out"]
        F2["struct fuse_conn<br/>fs/fuse/fuse_i.h:632"]
        F1 -->|"fuse_send_init"| F2
    end
    subgraph ovl["overlayfs"]
        O1["upper + lower trees<br/>no on-disk superblock"]
        O2["struct ovl_fs<br/>fs/overlayfs/ovl_entry.h:58"]
        O1 -->|"ovl_fill_super"| O2
    end
    E2 --> SB["struct super_block<br/>include/linux/fs.h:1445<br/>s_fs_info"]
    X2 --> SB
    B2 --> SB
    T2 --> SB
    F2 --> SB
    O2 --> SB
```

### 21.2.9 Filesystem-feature comparison

The visual comparison below groups the six filesystems by where their data actually lives and what mechanism protects consistency. The block-backed group is further split by its recovery strategy: ext4 uses a journal, XFS uses an intent log, and btrfs uses copy-on-write with checksums. The non-block group contains a memory-backed filesystem, a userspace protocol, and a stacker.

```mermaid
flowchart TB
    ROOT["Concrete filesystem"] --> BLOCK["Block-backed"]
    ROOT --> NONBLOCK["No private block device"]
    BLOCK --> EXT4["ext4<br/>journal + block groups<br/>CONFIG_EXT4_FS = y"]
    BLOCK --> XFS["XFS<br/>intent log + allocation groups<br/>CONFIG_XFS_FS NOT SET"]
    BLOCK --> BTRFS["btrfs<br/>copy-on-write + checksums<br/>CONFIG_BTRFS_FS NOT SET"]
    NONBLOCK --> TMPFS["tmpfs<br/>page cache + swap<br/>CONFIG_TMPFS enabled"]
    NONBLOCK --> FUSE["FUSE<br/>userspace daemon<br/>CONFIG_FUSE_FS NOT SET"]
    NONBLOCK --> OVL["overlayfs<br/>upper + lower layers<br/>CONFIG_OVERLAY_FS NOT SET"]
```

The same comparison in tabular form makes the details precise:

| Filesystem | Data location | Consistency mechanism | Primary in-core structure | Config state in reference build |
|---|---|---|---|---|
| ext4 | Block device, block groups | JBD2 journal, three data modes | `struct ext4_sb_info` | `CONFIG_EXT4_FS = y` |
| XFS | Block device, allocation groups | Intent log, metadata CRC | `struct xfs_mount` | `CONFIG_XFS_FS` NOT SET |
| btrfs | Block device, extents and trees | Copy-on-write, checksums | `struct btrfs_fs_info` | `CONFIG_BTRFS_FS` NOT SET |
| tmpfs | Page cache and swap | No persistent metadata | `struct shmem_sb_info` | `CONFIG_TMPFS` enabled |
| FUSE | Userspace daemon | Protocol negotiation and INIT | `struct fuse_conn` | `CONFIG_FUSE_FS` NOT SET |
| overlayfs | Underlying upper/lower trees | Depends on underlying filesystems | `struct ovl_fs` | `CONFIG_OVERLAY_FS` NOT SET |

### 21.2.10 Feature masks and mount-time validation

All three block-backed filesystems solve the same problem in the same way, even though the field names differ. A filesystem format evolves, and a kernel that understands an older version must be able to mount it while refusing a version whose on-disk layout it cannot interpret. The solution is a set of feature bits with a three-way contract. A compatible feature can be ignored by an older kernel. A read-only-compatible feature can be ignored for reading but makes writing unsafe. An incompatible feature makes the filesystem unmountable for a kernel that does not understand it.

ext4 expresses this with `s_feature_compat`, `s_feature_incompat`, and `s_feature_ro_compat` in `struct ext4_super_block` at `fs/ext4/ext4.h:1368-1370`. The comment at `fs/ext4/ext4.h:1352-1364` states the rule and adds that e2fsck is stricter than the kernel: the kernel refuses only on an unknown incompatible bit, while the checker refuses on an unknown bit in either compatible or incompatible set. `__ext4_fill_super()` evaluates these masks before it trusts any derived geometry, because a feature such as 64-bit block counts changes how the count fields must be interpreted.

XFS uses four masks in `struct xfs_sb`: `sb_features_compat`, `sb_features_ro_compat`, `sb_features_incompat`, and `sb_features_log_incompat`, all in the version-5 portion of the format at `fs/xfs/libxfs/xfs_format.h:164-168`. It also carries the historical `sb_features2` and the deliberately poisoned `sb_bad_features2` at lines 149 and 160; the comment explains that the latter is always overwritten when the in-core superblock is formatted to disk, so a value left there by an old kernel cannot be mistaken for a live feature set. `xfs_validate_sb_common()` and `xfs_validate_sb_read()` in `fs/xfs/libxfs/xfs_sb.c` check the masks together with geometry and magic before `xfs_readsb()` accepts the superblock. The `sb_crc` field protects the superblock itself, and the metadata UUID in `sb_meta_uuid` lets XFS reject a device that was replayed to an older state.

btrfs uses `compat_flags`, `compat_ro_flags`, and `incompat_flags` in `struct btrfs_super_block` at `include/uapi/linux/btrfs_tree.h:699-701`, backed by a checksum in `csum` and a selector in `csum_type`. The three-mask scheme is identical in intent to ext4's. The practical consequence for a reader is that the feature masks are always among the first things a fill function examines, and that a mount failure caused by an unknown feature is a deliberate safety decision rather than a parsing bug.

## 21.3 Mount glue: the fill_super path

### 21.3.1 The shared mount skeleton

Every filesystem in this chapter reaches `fill_super` through the same VFS machinery, which chapter 18 owns in full. A `struct file_system_type` supplies `init_fs_context`, and the context's `get_tree` method calls either `get_tree_bdev()` for a filesystem with a backing block device or `get_tree_nodev()` for one without. VFS allocates a `struct super_block`, invokes the filesystem's fill function, and expects the fill function to set `s_op`, create `s_root`, and return zero. On failure it must undo everything it allocated, because VFS will call the superblock destructor on a partially initialized object. This skeleton is why the six fill functions, despite very different bodies, all have the same shape: allocate private state, parse and validate parameters, read or negotiate metadata, set operation tables, create the root dentry, and commit the mount.

### 21.3.2 ext4

`ext4_fill_super()` at `fs/ext4/super.c:5716` is a thin wrapper. It calls `ext4_alloc_sbi()` to allocate a `struct ext4_sb_info`, stores it in `fc->s_fs_info`, rewrites slashes in `sb->s_id` to exclamation marks, sets the default superblock location `s_sb_block = 1`, and then delegates to `__ext4_fill_super()` at `fs/ext4/super.c:5255`. The wrapper's job is allocation and cleanup discipline: if the delegated fill fails, it calls `ext4_free_sbi()` and clears `fc->s_fs_info` before returning the error. On success it selects a human-readable description of the journal data mode from `test_opt(sb, DATA_FLAGS)`, emits a ratelimited mount message, calls `ext4_update_overhead()`, and returns zero. `ext4_get_tree()` at `fs/ext4/super.c:5766` calls `get_tree_bdev(fc, ext4_fill_super)`, which is the block-device path. Parameter parsing lives in `ext4_init_fs_context()`, and the `struct ext4_fs_context` it builds is what the fill function reads through `fc->fs_private`.

The delegated `__ext4_fill_super()` is where the format is validated. It reads the superblock through the buffer head, checks the magic and feature masks, calls `ext4_check_descriptors()` to validate group descriptors, loads the journal with `ext4_load_journal()`, sets the block size with `sb_min_blocksize()`, initializes the buddy allocator's `struct ext4_group_info` array, and creates the root inode through the ext4 inode operations. Journal recovery happens here, before the mount is visible, which is why a crash-consistent ext4 mount does not expose a half-applied transaction.

### 21.3.3 XFS

`xfs_fs_fill_super()` at `fs/xfs/xfs_super.c:1670` starts from a `struct xfs_mount` that was already allocated by `xfs_init_fs_context()` and placed in `sb->s_fs_info`. It sets `mp->m_super = sb`, copies VFS mount flags into XFS feature flags — `SB_RDONLY` calls `xfs_set_readonly()`, `SB_DIRSYNC` sets `XFS_FEAT_DIRSYNC`, and `SB_SYNCHRONOUS` sets `XFS_FEAT_WSYNC` — and calls `xfs_fs_validate_params()` to reject incompatible parameter combinations. It then calls `sb_min_blocksize()` with `BBSIZE`, installs `xfs_xattr_handlers`, `xfs_export_operations`, and `xfs_super_operations`, and optionally installs quota operations under `CONFIG_XFS_QUOTA`.

The remaining sequence is a careful ladder of resources that must each be unwound on error. `xfs_open_devices()` opens the data, log, and realtime devices. `xfs_debugfs_mkdir()` creates a debugfs directory when debugging is enabled. `xfs_init_mount_workqueues()`, `xfs_init_percpu_counters()`, and `xfs_inodegc_init_percpu()` create the deferred-work infrastructure. Per-CPU statistics are allocated. `xfs_readsb()` reads and validates the on-disk superblock; internally it relies on `xfs_validate_sb_common()` and `xfs_validate_sb_read()` in `fs/xfs/libxfs/xfs_sb.c` to check magic, geometry, and feature bits. The log is mounted with `xfs_log_mount()`, which is where log recovery happens. Only after the log is replayed does XFS create the root inode and the root dentry. The `goto` labels in the function — `out_shutdown_devices`, `out_destroy_workqueues`, `out_destroy_counters`, and so on — mirror the allocation ladder in reverse, which is the standard kernel pattern for a multi-resource mount path. `xfs_fs_get_tree()` at `fs/xfs/xfs_super.c:2003` calls `get_tree_bdev(fc, xfs_fs_fill_super)`.

### 21.3.4 btrfs

`btrfs_fill_super()` at `fs/btrfs/super.c:962` receives a `struct super_block` and a `struct btrfs_fs_devices` describing the set of devices in the filesystem. It sets `s_maxbytes` to `MAX_LFS_FILESIZE`, `s_magic` to `BTRFS_SUPER_MAGIC`, `s_op` to `btrfs_super_ops`, the default dentry operations to `btrfs_dentry_operations`, `s_export_op` to `btrfs_export_ops`, and `s_xattr` to `btrfs_xattr_handlers`. Under `CONFIG_FS_VERITY` it installs `btrfs_verityops`. It sets `s_time_gran = 1` and adds `SB_I_CGROUPWB | SB_I_ALLOW_HSM` to `s_iflags`, declaring that the filesystem participates in cgroup writeback and supports the hardware-swap interface. `super_setup_bdi()` initializes writeback.

The decisive call is `open_ctree()` at `fs/btrfs/disk-io.c`, which reads the superblock, verifies its checksum, reads the chunk tree through `btrfs_read_chunk_tree()`, sets up all the roots in `struct btrfs_fs_info`, replays the log if needed, and starts the transaction machinery. After it returns, `btrfs_fill_super()` calls `btrfs_iget()` on `BTRFS_FIRST_FREE_OBJECTID` in `fs_info->fs_root` to obtain the root inode and `d_make_root()` to create the root dentry. It then sets `SB_ACTIVE`. On any failure after `open_ctree()`, it calls `close_ctree()` to tear down the transaction and device state. The caller, `btrfs_get_tree()`, invokes this function from `fs/btrfs/super.c:1951` after device discovery has completed, which is why btrfs can assemble a multi-device filesystem before any superblock is filled.

### 21.3.5 tmpfs

`shmem_fill_super()` at `mm/shmem.c:4989` is the shortest of the six fill functions because there is no device to open and no on-disk format to validate. It allocates `struct shmem_sb_info` with `kzalloc()`, rounding the size up to `L1_CACHE_BYTES` to resist false sharing, and stores it in `sb->s_fs_info`. Under `CONFIG_TMPFS`, a normal mount gets defaults: `shmem_default_max_blocks()` and `shmem_default_max_inodes()` supply limits when the user did not specify them, `CONFIG_TMPFS_INODE64` selects the default inode-number width, and `noswap` is taken from the context. An internal `SB_KERNMOUNT` instance instead gets `SB_NOUSER` and unlimited defaults. The function installs `shmem_export_ops` and sets `SB_NOSEC`. Under `CONFIG_UNICODE` it validates that a strict-encoding option is accompanied by an encoding and installs `shmem_ci_dentry_ops` when casefolding is active. Outside `CONFIG_TMPFS`, it simply marks the superblock `SB_NOUSER`. It then copies the parsed size, inode, ownership, mode, huge-page, and memory-policy options into `sbinfo`, sets `DCACHE_DONTCACHE` in `s_d_flags`, and creates the root dentry with `d_make_root()`. `shmem_init_fs_context()` supplies the parameter specification, and `get_tree_nodev(fc, shmem_fill_super)` at `mm/shmem.c:5121` is the get-tree path.

### 21.3.6 FUSE

`fuse_fill_super()` at `fs/fuse/inode.c:1938` validates the connection before delegating. It requires that `ctx->file`, `rootmode`, `user_id`, and `group_id` all be present, that the file's operations are `fuse_dev_operations`, and that the user namespace that opened `/dev/fuse` matches `sb->s_user_ns`. It then calls `fuse_fill_super_common()` at `fs/fuse/inode.c:1820`, which allocates the mount and connection objects, installs `struct fuse_conn`, sets `s_op` and `s_d_op`, creates the root dentry, and records the connection in the superblock. A memory barrier makes `file->private_data` visible on all CPUs. Finally `get_fuse_mount_super()` retrieves the mount and `fuse_send_init()` sends the INIT request to the daemon and waits for the reply. The mount is not usable until INIT has negotiated protocol version and capability flags; `initialized` in `struct fuse_conn` records that state, and allocation of new requests is suspended until it is set. `fuse_get_tree()` at `fs/fuse/inode.c:1983` chooses between the block-device and nodev paths depending on whether the context carries a file descriptor for a pre-initialized connection.

### 21.3.7 overlayfs

`ovl_fill_super()` at `fs/overlayfs/super.c:1372` starts from a `struct ovl_fs` allocated by `ovl_init_fs_context()` and stored in `sb->s_fs_info`. It verifies that the context's user namespace matches the current user namespace, installs dentry operations with `ovl_set_d_op()`, and prepares credentials with `prepare_creds()` when the filesystem did not already force instantiation. It overrides credentials with `ovl_override_creds()` so that all subsequent lookups use the mounter's authority rather than the caller's. `ovl_fs_params_verify()` checks the parsed options in `struct ovl_config`, and a missing `lowerdir` is rejected.

The layer array is then allocated with `kcalloc(ctx->nr + 1, sizeof(struct ovl_layer))`, with index zero reserved for the upper layer even when no upper layer exists. `sb->s_stack_depth` starts at zero and is raised as underlying layers are examined; `sb->s_maxbytes` is set to `MAX_LFS_FILESIZE`; `last_ino` is initialized to one. The `xino` option is handled by setting `xino_mode` to `BITS_PER_LONG - 32`, with a warning and fallback to `xino=off` when that evaluates to zero. `sb->s_op` is set to `ovl_super_operations` before the trap inodes are created, because `alloc_inode` and `destroy_inode` are needed for the cache traps. `ovl_get_upper()` resolves the upper directory and requires a work directory; `ovl_get_lowerstack()` at `fs/overlayfs/super.c:1171` resolves the lower directories and builds the `struct ovl_entry` lower stack. The root dentry is created with `d_make_root()` from the resulting entry. The function is declared `int ovl_fill_super(...)` rather than `static` because other overlayfs files call it during layer setup.

### 21.3.8 Mount-path diagram

The diagram below shows how the shared VFS entry points diverge into the six fill functions. The block-backed filesystems go through `get_tree_bdev()`; tmpfs, FUSE in its nodev form, and overlayfs go through `get_tree_nodev()`. ext4's delegation to `__ext4_fill_super()` and FUSE's delegation to `fuse_fill_super_common()` are shown explicitly because they are easy to miss when reading only the outer function.

```mermaid
flowchart TD
    VFS["VFS mount construction<br/>chapter 18"] --> BD["get_tree_bdev"]
    VFS --> ND["get_tree_nodev"]
    BD --> E["ext4_fill_super<br/>fs/ext4/super.c:5716"]
    BD --> X["xfs_fs_fill_super<br/>fs/xfs/xfs_super.c:1670"]
    BD --> BT["btrfs_fill_super<br/>fs/btrfs/super.c:962"]
    ND --> S["shmem_fill_super<br/>mm/shmem.c:4989"]
    ND --> FA["fuse_fill_super<br/>fs/fuse/inode.c:1938"]
    ND --> O["ovl_fill_super<br/>fs/overlayfs/super.c:1372"]
    E --> E2["__ext4_fill_super<br/>fs/ext4/super.c:5255"]
    FA --> F2["fuse_fill_super_common<br/>fs/fuse/inode.c:1820"]
    F2 --> F3["fuse_send_init"]
    E2 --> ROOT["s_root + s_op installed"]
    X --> ROOT
    BT --> ROOT
    S --> ROOT
    F3 --> ROOT
    O --> ROOT
```

## 21.4 ext4 in depth

### 21.4.1 Block groups and descriptors

ext4 divides a block device into block groups, each of which carries its own copy of the group descriptor table, block bitmap, inode bitmap, and inode table. The count and geometry come from `s_blocks_per_group` and `s_inodes_per_group` in `struct ext4_super_block` and are cached as `s_blocks_per_group` and `s_inodes_per_group` in `struct ext4_sb_info`. The descriptors themselves are `struct ext4_group_desc` entries, and the buffer heads holding them are in `s_group_desc`. This layout is what lets ext4 keep allocation local: a file's data blocks and inode can be placed in the same group, reducing seek distance on spinning media and improving locality on all devices. `s_group_info` holds the `struct ext4_group_info` buddy allocator for free-block management, and `s_blockgroup_lock` serializes operations that cross groups.

The flexible block group feature, signaled by a feature bit, allows the metadata of several groups to be packed together, and the 64-bit feature extends the block counts through the `s_blocks_count_hi` field. `ext4_update_overhead()` recomputes the number of metadata clusters so that free-space accounting does not count blocks reserved for the filesystem's own structures. The `s_overhead` field in `struct ext4_sb_info` caches that result.

### 21.4.2 Inodes and extents

An ext4 inode is `struct ext4_inode` on disk and `struct ext4_inode_info` in core, with the standard `container_of` relationship to the generic `struct inode`. The `s_inode_size` field allows inodes larger than 128 bytes so that extra timestamps and other fields fit. The first non-reserved inode comes from `s_first_ino`. Directory lookup uses a hash when the appropriate feature is set, and `s_hash_seed` and `s_def_hash_version` in the superblock are mirrored by `s_hash_seed` and `s_def_hash_version` in `struct ext4_sb_info`.

Extents replace the indirect block tree of earlier designs. `struct ext4_extent` maps a logical block range to a physical block range in one entry, and entries are stored in a tree whose root lives in the inode. This matters for large files: a single extent can describe many contiguous blocks, so metadata overhead and lookup depth both fall. It also interacts with the block layer: a large extent becomes a long bio that chapter 20's splitting logic may divide into several requests. ext4 does not decide how those requests are scheduled; it only supplies the sector ranges.

### 21.4.3 Journaling modes

ext4's journal is a `struct journal_s` pointer in `s_journal`, managed by the JBD2 layer. Three data modes are selected by `test_opt(sb, DATA_FLAGS)` in `ext4_fill_super()`: `EXT4_MOUNT_JOURNAL_DATA`, `EXT4_MOUNT_ORDERED_DATA`, and `EXT4_MOUNT_WRITEBACK_DATA` (the third appears as "writeback data mode" in the mount message at `fs/ext4/super.c:5746`). In journal mode, both metadata and data are written to the journal before being checkpointed. In ordered mode, the default in most configurations, only metadata is journaled but the kernel guarantees that data blocks are written before the metadata that references them. In writeback mode, data may be written after the metadata commit, which is faster but weaker. `s_commit_interval`, `s_max_batch_time`, and `s_min_batch_time` in `struct ext4_sb_info` control how often the journal commits and how transactions are batched. The orphan list `s_orphan` handles inodes that were unlinked but still open at crash time.

The interaction with chapter 19 is direct: dirty folios reach the journal through the filesystem's writeback path, and the journal's commit path writes metadata buffers through the same block layer that data writes use. The filesystem owns the ordering decision; the writeback and block layers own the mechanics of moving pages and bios.

### 21.4.4 Allocation and the multilevel buddy allocator

Group descriptors tell ext4 where a group's bitmaps and inode table live, but they do not by themselves answer the question of which free block to hand out. That is the job of the multilevel buddy allocator whose state lives in `struct ext4_sb_info`. `s_group_info` is an RCU-protected array of `struct ext4_group_info` objects, one per group, each describing free extents at several orders. `s_buddy_cache` is the `struct inode` used to back that metadata, and `s_md_lock` protects the buddy data against concurrent modification. `s_group_info_size` records the per-group allocation size, and `s_desc_per_block` and `s_desc_size` describe how descriptors are packed into blocks. The helper `EXT4_SB()` converts a generic `struct super_block` pointer to the private structure, and `EXT4_I()` does the same for an inode; both are defined in `fs/ext4/ext4.h`.

The tunables in `struct ext4_sb_info` read like a description of a search strategy. `s_mb_max_to_scan` and `s_mb_min_to_scan` bound how much of a group the allocator examines before deciding. `s_mb_order2_reqs` records requests for physically contiguous pairs, `s_mb_stream_request` biases toward sequential placement, and `s_mb_group_prealloc` controls how much space is preallocated per group. `s_mb_avg_fragment_size` and `s_mb_largest_free_orders` are xarrays that cache fragmentation statistics across groups so that a new allocation starts with a good guess. `s_mb_free_pending` is an atomic count of frees waiting to be merged, and `s_mb_prefetch` plus `s_mb_prefetch_limit` control how much buddy metadata is read ahead of the current allocation.

Discard and delayed freeing are part of the same picture. `s_discard_list` and `s_discard_work` schedule TRIM operations for blocks that are no longer in use, which matters for solid-state devices. `s_freed_data_list` holds data blocks whose release must wait until a journal commit completes, and `s_retry_alloc_pending` records that an allocation failed and should be retried after those frees land. The design keeps allocation local to a group when possible but gives the allocator enough global information to avoid fragmenting the filesystem. The resulting block ranges are what ext4 encodes in extents and later hands to `submit_bio()`; the scheduling of those bios is the block layer's concern, described in [20-block-layer.md](20-block-layer.md).

## 21.5 XFS in depth

### 21.5.1 Allocation groups

An XFS filesystem is partitioned into allocation groups, each described by `sb_agblocks` and counted by `sb_agcount` in `struct xfs_sb`. Each group contains its own free-space btrees and inode allocation btrees, and the kernel can allocate from different groups concurrently without contending on a single global lock. `m_agno_log` in `struct xfs_mount` caches the log of the group count, `m_maxagi` records the highest group used for inode allocation, and `m_ag_prealloc_blocks` and `m_ag_max_usable` record reserved and usable space. The derived btree geometry arrays `m_alloc_mxr`, `m_alloc_mnr`, `m_bmap_dmxr`, and `m_bmap_dmnr` give the record capacities at each level of the allocation and block-mapping btrees, and `m_alloc_maxlevels` and `m_bm_maxlevels` bound their depth. These values are precomputed at mount so that allocation code never has to divide or guess at run time.

Reverse-mapping and refcount btrees add two more dimensions. `m_rmap_mxr` and `m_rmap_mnr` describe the reverse map, which answers "which inode owns this block"; `m_refc_mxr` and `m_refc_mnr` describe the refcount tree, which makes shared blocks possible and underpins reflink and copy-on-write. `m_rmap_maxlevels` and `m_refc_maxlevels` bound their depths. The presence of a `struct xfs_btree_cur` cursor type in the source is a reminder that nearly every metadata operation in XFS is a btree traversal.

### 21.5.2 The intent log and deferred work

XFS does not journal metadata blocks in the ext4 sense. It logs intent records that describe an operation and then replays unfinished operations at mount. `m_ail` is the active item list of items pending writeback to the log, and `m_log` is the `struct xlog` that represents the on-disk log, whether internal at `sb_logstart` or external at `m_logdev_targp`. `xfs_log_mount()` initializes the log and performs recovery. Metadata CRC fields such as `sb_crc` and `sb_meta_uuid` let the kernel detect torn writes and stale-device replays before trusting a block.

Deferred work is a defining characteristic of the modern XFS implementation. `m_buf_workqueue`, `m_unwritten_workqueue`, `m_reclaim_workqueue`, `m_sync_workqueue`, `m_blockgc_wq`, and `m_inodegc_wq` are workqueues created during mount. The per-CPU `m_inodegc` handles inode garbage collection, `m_filestream` is a `struct xfs_mru_cache` for directory filestreams, and `m_quotainfo` holds quota state. `m_features` records which filesystem features are active, including `XFS_FEAT_DIRSYNC` and `XFS_FEAT_WSYNC` set from VFS mount flags. The practical effect is that an XFS system call often completes before the underlying metadata work is finished; the workqueues finish it asynchronously. This is why unmount and log force are meaningful operations: they wait for deferred work to quiesce.

### 21.5.3 Realtime device, quota, and geometry helpers

The three `struct xfs_buftarg` pointers in `struct xfs_mount` are the reason XFS can span several block devices. `m_ddev_targp` is the data device, `m_logdev_targp` is an optional external log device named by `m_logname`, and `m_rtdev_targp` is an optional realtime device named by `m_rtname`. The corresponding on-disk superblock fields are `sb_dblocks` and `sb_rblocks` for data and realtime block counts, `sb_rextents` and `sb_rextsize` for realtime extents, `sb_rbmblocks` for the realtime bitmap, and `sb_logstart` for an internal log. A newer realtime-group layout adds `sb_rgcount`, `sb_rgextents`, and `sb_rtstart`; the mount caches the realtime group geometry in `m_rtx_per_rbmblock`, `m_rtxblklog`, and `m_rtrefc_maxlevels`. `m_rtsb_bp` is a `struct xfs_buf` for the realtime superblock and `m_rtdirip` is the root of the realtime metadata directory. Code that does not use a realtime device simply sees zero counts and null targets, so the same mount path handles both layouts.

Quota state is split between the on-disk superblock and the mount. `sb_uquotino`, `sb_gquotino`, and `sb_pquotino` are the user, group, and project quota inodes, and `sb_qflags` records which quotas are enabled. `m_quotainfo` is the in-core quota structure and `m_qflags` is the mount-level flag word. `xfs_fs_validate_params()` checks that the requested quota and device options are mutually consistent before any device is opened. The derived geometry helpers deserve one more mention: `m_blockmask` is `sb_blocksize - 1`, `m_blockwsize` is the block size in words, `m_blkbit_log` and `m_blkbb_log` convert between block and bit or byte shifts, and `m_dalign` and `m_swidth` record stripe unit and width. All of these are computed once so that the hot allocation path can use shifts and masks instead of division.

## 21.6 btrfs in depth

### 21.6.1 Copy-on-write and tree roots

btrfs never overwrites a live metadata block. A transaction writes new copies of changed blocks and then publishes a new superblock pointing at the new roots. This is why `struct btrfs_fs_info` is dominated by `struct btrfs_root` pointers: a consistent filesystem image is a set of roots at a particular generation, not a set of mutable in-place tables. `tree_root` is the root of the root tree, which indexes all other trees; `chunk_root` maps logical addresses to physical devices; `fs_root` is the filesystem tree holding files and directories; `dev_root` holds device information; `quota_root` and `uuid_root` hold quota and UUID state; `data_reloc_root` supports relocation; `block_group_root` and `stripe_root` support block-group and RAID bookkeeping; and `log_root_tree` indexes the per-subvolume log trees used for fast fsync.

`generation` in `struct btrfs_fs_info` is the current transaction generation. The comments at `fs/btrfs/fs.h:497-520` require that it be read and written through `btrfs_get_fs_generation()` and `btrfs_set_fs_generation()` because a transaction handle may hold a stable view while other writers advance it. `last_trans_committed` is similarly accessed through helpers. `last_reloc_trans` records the most recent relocation transaction. This generation discipline is what makes snapshots cheap: a snapshot is a new root that points at the same tree blocks as its source, and copy-on-write diverges the two only when one of them is modified.

### 21.6.2 Extents, checksums, and RAID

The `mapping_tree` in `struct btrfs_fs_info` is an rb-tree cached under `mapping_tree_lock` that maps logical addresses to physical extents. The chunk tree, read at mount through `btrfs_read_chunk_tree()`, describes how logical address space is striped or mirrored across devices. `num_devices` in the on-disk superblock counts the devices, and each device carries a `struct btrfs_dev_item`. The `sys_chunk_array` in the superblock carries enough mapping information to read the chunk tree before the full map is available, which is the bootstrap problem every RAID-capable filesystem must solve.

Checksums are first-class. `csum_type` in the superblock selects the algorithm, and `csum` in the superblock header is itself a checksum. Data and metadata extents carry checksums, so btrfs can detect silent corruption rather than only missing blocks. This is a structural difference from ext4 and XFS, where checksums are primarily a metadata integrity feature. `csum_type` and the `struct btrfs_extent_item` on-disk type are part of the format, not an optional add-on.

The block-reservation objects deserve a second mention in this context. Because copy-on-write requires allocating new blocks before freeing old ones, a transaction must reserve space for all metadata it might write. `global_block_rsv`, `trans_block_rsv`, `chunk_block_rsv`, `delayed_block_rsv`, `delayed_refs_rsv`, and `treelog_rsv` separate those reservations by purpose. `free_chunk_space` tracks unallocated space at the chunk level. The design prevents a transaction from starting work it cannot finish, which is a harder problem in a copy-on-write filesystem than in an in-place one.

### 21.6.3 Delayed refs and the transaction boundary

Copy-on-write makes a block free operation tricky. When an extent is removed, the corresponding refcount must be updated, but the metadata that records the refcount may itself be shared with a snapshot. btrfs therefore defers the refcount update: it records a delayed reference and merges many such records into one btree modification at commit time. `delayed_refs_rsv` reserves the space for that eventual modification, and `delayed_block_rsv` covers deferred block insertions. `global_root_tree` guarded by `global_root_lock` and `fs_roots_radix` guarded by `fs_roots_radix_lock` let the transaction find every root that must be written. `commit_interval` in `struct btrfs_fs_info` controls how often a full transaction is committed, and `mount_opt` records options such as compression and flush policy that change the commit path.

The commit interface is deliberately simple from the VFS point of view. `btrfs_sync_fs()` at `fs/btrfs/super.c:1016` is the implementation behind the sync super operation. When `wait` is zero it calls `filemap_flush()` on the btree inode's mapping and returns; when `wait` is nonzero it calls `btrfs_wait_ordered_roots()` and attaches a transaction barrier. Ordered roots are those with pending data writes that must reach stable storage before the metadata commit, which is the same ordering guarantee that ext4's ordered mode provides but expressed in a copy-on-write data structure. `close_ctree()` is the mirror image: it waits for outstanding transactions, writes the final superblock, and tears down the roots and devices. The pair brackets the filesystem's lifetime and is why an unmount of btrfs can take noticeably longer than an unmount of tmpfs.

## 21.7 tmpfs in depth

### 21.7.1 No block device, no on-disk format

`shmem_fill_super()` never calls `sb_min_blocksize()` and never sets `s_bdev`. There is no superblock to read, no feature mask to validate, and no journal to recover. The only limits are the ones chosen at mount: `max_blocks` and `max_inodes` come from `shmem_default_max_blocks()` and `shmem_default_max_inodes()` unless the user supplied `size=` or `nr_inodes=`. `free_ispace` starts at `max_inodes * BOGO_INODE_SIZE` and is decremented as inodes are allocated, providing a coarse inode-space limit. `stat_lock` protects these counters. `used_blocks` is a per-CPU counter because block accounting is on the hot path.

The internal `SB_KERNMOUNT` instance is different from a user-visible tmpfs mount: it gets `SB_NOUSER`, unlimited defaults, and a per-CPU `ino_batch` for fast inode-number allocation. This is the instance that backs System V shared memory and other kernel users, and it explains why `mm/shmem.c` appears in both the memory-management and filesystem parts of the tree.

### 21.7.2 Interaction with reclaim and swap

A tmpfs file's contents are folios in the page cache, owned by the same `struct address_space` machinery that chapter 19 describes. When the file is written, the folios are marked dirty and the flusher workqueue is ready to write them out — but there is no block device to write to. Instead, `shmem_writeout()` in `mm/shmem.c` moves folios to swap. The `noswap` option in `struct shmem_sb_info` controls whether this instance participates in that path. `huge` controls whether transparent huge pages are attempted, and `mpol` supplies the default `struct mempolicy *` for mappings, which is the point of contact with chapter 17.

The `shrinklist` and `shrinklist_len` fields in `struct shmem_sb_info` let the shrinker find inodes whose pages can be reclaimed. `DCACHE_DONTCACHE` in `s_d_flags` tells the dentry cache not to retain dentries aggressively, which is appropriate for a filesystem whose contents disappear on unmount. `full_inums` selects 32-bit or 64-bit inode numbers, and `CONFIG_TMPFS_INODE64` supplies the default. The practical result is a filesystem with very little mount-time code but deep coupling to the memory-management subsystem.

## 21.8 FUSE in depth

### 21.8.1 The INIT negotiation

A FUSE mount is not valid until the kernel and the daemon agree on a protocol. `fuse_send_init()` sends a `struct fuse_init_out`-shaped request and waits for the daemon's reply, which carries the protocol version and capability flags. `max_read`, `max_write`, and `max_pages` in `struct fuse_conn` are bounded by the reply, and `max_pages_limit` constrains the negotiation itself. The `initialized` flag is set only after the reply is accepted; until then, request allocation is suspended. `blocked` and `blocked_waitq` handle the case where the connection is closed or too many background requests are outstanding.

The credential check in `fuse_fill_super()` is part of the security model. A process cannot take a file descriptor for `/dev/fuse` opened in one user namespace and use it to mount in another, because the fill function compares `ctx->file->f_cred->user_ns` with `sb->s_user_ns`. `user_id`, `group_id`, `pid_ns`, and `user_ns` in `struct fuse_conn` then record the mount's identity for the lifetime of the connection. Chapter 26 owns the namespace machinery; this chapter states only that FUSE consumes it.

### 21.8.2 Request life cycle

A VFS operation on a FUSE inode allocates a `struct fuse_req`, fills in an opcode and arguments, and queues it on `struct fuse_iqueue` for the daemon to read from `/dev/fuse`. The daemon writes a reply back, and the kernel completes the request and wakes the waiting task. `khctr` allocates the unique file handles that let the daemon refer to kernel-side objects without exposing kernel addresses. `polled_files` is the rb-tree of files waiting for poll events, keyed by poll handle. `max_background`, `congestion_threshold`, `num_background`, and `active_background` throttle the number of requests in flight so that a daemon that stops reading cannot cause unbounded memory growth; `bg_queue` holds requests set aside for later queuing, guarded by `bg_lock`.

The division of ownership is clean. FUSE owns the request format, the connection state, and the queueing policy. The VFS owns the syscall interface and the object model. The page cache interacts through the same `struct address_space` as other filesystems, with writeback eventually becoming FUSE requests rather than bios. This is why FUSE appears in this chapter rather than in the block-layer chapter: it is a filesystem implementation even though it never calls `submit_bio()` itself.

## 21.9 overlayfs in depth

### 21.9.1 Layers and whiteouts

An overlayfs mount has an optional writable upper layer and one or more read-only lower layers. `numlayer` counts the upper layer plus the lower layers, `numdatalayer` counts data-only lower layers, and `numfs` counts distinct underlying superblocks. The upper layer is always `layers[0]`, even when no upper layer was supplied; this invariant is established in `ovl_fill_super()` at `fs/overlayfs/super.c:1421-1428` and is why the helper `ovl_upper_mnt()` at `fs/overlayfs/ovl_entry.h:103` returns `ofs->layers[0].mnt`. `workdir` is a directory on the same filesystem as the upper layer and is required when an upper layer is present; it is used for the internal operations that copy a lower file up before it is modified.

A lookup searches the upper layer first and then the lower layers in order. The result is a `struct ovl_entry` whose lower stack is an array of `struct ovl_path`. `ovl_numlower()`, `ovl_lowerstack()`, `ovl_lowerpath()`, and `ovl_lowerdata()` decode that stack. When a name exists in the upper layer, it hides the lower entries; when a name was deleted from the upper layer, a whiteout marker records the deletion. The shared whiteout cache in `struct ovl_fs` — `whiteout`, `no_shared_whiteout`, and `whiteout_lock` — lets the filesystem reuse a single whiteout inode across many directories when the underlying filesystem supports it.

### 21.9.2 Inode numbers, traps, and index

Because a dentry may represent an object in several layers, overlayfs cannot use the lower inode number directly without risking collisions. `xino_mode` selects how many high bits of the inode number encode the layer, and `last_ino` allocates non-persistent inode numbers when `xino` is off. The `struct ovl_config` field `xino` records the user's choice. `ovl_fill_super()` sets `xino_mode` to `BITS_PER_LONG - 32` on 64-bit kernels and warns and disables it when that is zero.

Cache traps are another consequence of stacking. `workbasedir_trap` and `workdir_trap` in `struct ovl_fs` reserve inodes for the work directories so that user lookups cannot alias them; `ovl_setup_trap()` is called for both the work directory and lower directories during mount. This is why `sb->s_op` is installed before the traps are created: the filesystem's `alloc_inode` and `destroy_inode` callbacks must be active for the trap mechanism to work. The `index` directory under `workbasedir` supports NFS export by giving stable inode identities to copied-up objects. `errseq` records a read-only snapshot of the upper superblock's error state on volatile mounts, so a volatile overlayfs can report errors without dereferencing a superblock that may have changed underneath it.

### 21.9.3 Copy-up and the write boundary

A read from a lower layer is a direct read from the underlying filesystem; overlayfs does not buffer file contents. A write to a lower file is different, because the lower tree must remain unchanged. The first modification triggers a copy-up: the file is copied into the upper layer through the work directory, the overlayfs dentry is reattached to the new upper inode, and the write proceeds against that copy. The cost is paid once per file, not once per write, and it is why the work directory must be on the same filesystem as the upper directory. `ovl_should_sync()` at `fs/overlayfs/ovl_entry.h:123` returns false when the `volatile` option is set, which suppresses the synchronization that would otherwise make copied-up state durable.

The `metacopy` option changes what is copied. Without it, the entire file is copied on the first metadata change; with it, only the inode metadata is copied and data continues to be read from the lower file until a data write forces a full copy. `noxattr` in `struct ovl_fs` records that the underlying filesystem does not support extended attributes, and `nofh` records that it cannot provide file handles, which disables NFS export even when an index directory exists. `casefold` records a case-insensitive configuration. `namelen` is the minimum name length across the layers, because a name that fits in one underlying filesystem might not fit in another. `numfs` matters here too: when all layers share one filesystem, overlayfs can use that filesystem's inode numbers more directly; when they do not, `xino_mode` and `last_ino` carry more of the identity burden.

The write boundary is therefore not a block boundary. An overlayfs write becomes a copy-up in the upper filesystem plus an ordinary write in that filesystem; if the upper filesystem is ext4, the eventual bio is exactly the one described in section 21.4. This is the clearest example of why overlayfs owns no storage of its own: it adds a namespace transformation on top of filesystems that already own the data, and all of the durability and I/O behavior belongs to those underlying filesystems.

## 21.10 Interactions with other subsystems

The consumer relationships are the reason this chapter sits in Part V between the VFS and the I/O chapters. [18-virtual-filesystem.md](18-virtual-filesystem.md) owns the superblock lifecycle, the dentry and inode caches, pathname lookup, and the new mount API; this chapter fills `s_fs_info`, installs `s_op`, and creates `s_root` but does not re-derive how VFS calls those hooks. [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md) owns folios, dirty tracking, and the flusher; this chapter supplies the `struct address_space` operations and the writeout boundaries — including tmpfs's swap path — but does not re-explain readahead or throttling. [20-block-layer.md](20-block-layer.md) owns the `struct bio` and request path; ext4, XFS, and btrfs submit bios with sector ranges already decided, and this chapter stops at that boundary.

[22-file-io-and-io-uring.md](22-file-io-and-io-uring.md) consumes the canonical filesystem names defined here when it describes how a file offset becomes a physical block through the `iomap` interface. This chapter states only that the consumer relationship exists; it does not describe the mapping path itself. [26-namespaces-and-cgroups.md](26-namespaces-and-cgroups.md) owns mount namespaces and user namespaces; FUSE's namespace checks and overlayfs's creator credentials are consumers of that machinery. [23-device-model-and-drivers.md](23-device-model-and-drivers.md) and [24-char-and-block-drivers.md](24-char-and-block-drivers.md) own the device side of the block-backed filesystems and the character device `/dev/fuse`. [25-iommu-and-dma.md](25-iommu-and-dma.md) owns the DMA mapping that happens below the block layer. [17-numa-and-memory-policy.md](17-numa-and-memory-policy.md) owns the memory-policy machinery that tmpfs's `mpol` field references.

The non-interactions are as important as the interactions. This chapter does not describe how a syscall reaches a filesystem method; that is [06-system-calls-and-entry.md](06-system-calls-and-entry.md) and [18-virtual-filesystem.md](18-virtual-filesystem.md). It does not describe how a cgroup writeback controller is configured; that is [26-namespaces-and-cgroups.md](26-namespaces-and-cgroups.md). It does not describe how a debugfs directory is created even though XFS creates one during mount; debugfs is owned by [23-device-model-and-drivers.md](23-device-model-and-drivers.md). Keeping these edges explicit means each mechanism has one owning chapter and one authoritative description.

## 21.11 Then and now

> **Then and now:** The 2.6-era filesystem chapter described the block filesystem of its day around a superblock whose private state was a compact collection of counters, an inode whose block map was an array of direct and indirect pointers, and a directory entry format that the VFS layer knew about by name. The default filesystem of that era was ext2, and its journaled successor ext3 was introduced as a compatibility-oriented step that added a journal to the same basic on-disk layout. Linux 6.18 keeps the idea of a superblock with private state but changes nearly every mechanism beneath it. ext4 replaces the indirect block map with extents and adds feature masks, flexible block groups, and 64-bit block counts; the journal is now the JBD2 layer with explicit data modes. XFS and btrfs, which were marginal or absent in the original scope, now represent two mature and structurally different designs: allocation-group btrees with an intent log on one side, and copy-on-write trees with first-class checksums and RAID on the other. tmpfs, FUSE, and overlayfs show that a filesystem need not own a block device at all. The old navigation anchors — indirect blocks, a single default filesystem, and a VFS that understood specific on-disk directory formats — should not be used to read this tree; the structures named in this chapter are the ones that exist now.

## 21.12 Configuration summary

The table below records the exact symbols and states used in this chapter. States are those of `arch/x86/configs/x86_64_defconfig` combined with Kconfig defaults and select chains where the defconfig has no line. A defaultless tristate with no defconfig line and no select chain is NOT SET; a satisfied dependency does not enable a defaultless symbol.

| Symbol | State | Basis |
|---|---|---|
| `CONFIG_EXT4_FS` | `=y` | `arch/x86/configs/x86_64_defconfig:233` |
| `CONFIG_TMPFS` | enabled | selected by `CONFIG_DRM_I915=y` at `arch/x86/configs/x86_64_defconfig:194` through `drivers/gpu/drm/i915/Kconfig:11-12` |
| `CONFIG_SHMEM` | enabled | `default y` at `init/Kconfig:1818-1820`, also selected by i915 |
| `CONFIG_TMPFS_INODE64` | NOT SET | `default n` at `fs/Kconfig:216`, absent from defconfig |
| `CONFIG_XFS_FS` | NOT SET | defaultless tristate, absent from defconfig, no select chain |
| `CONFIG_XFS_QUOTA` | NOT SET | depends on `CONFIG_XFS_FS`, which is not set |
| `CONFIG_BTRFS_FS` | NOT SET | defaultless tristate, absent from defconfig, no select chain |
| `CONFIG_FUSE_FS` | NOT SET | defaultless tristate, absent from defconfig, no select chain |
| `CONFIG_OVERLAY_FS` | NOT SET | defaultless tristate, absent from defconfig, no select chain |
| `CONFIG_OVERLAY_FS_DEBUG` | NOT SET | `default n` at `fs/overlayfs/Kconfig:131`, depends on `CONFIG_OVERLAY_FS` |
| `CONFIG_FS_VERITY` | NOT SET | defaultless boolean, absent from defconfig, no select chain (`fs/verity/Kconfig:3`) |
| `CONFIG_UNICODE` | NOT SET | defaultless tristate, absent from defconfig, no select chain (`fs/unicode/Kconfig:5`) |
| `CONFIG_TRANSPARENT_HUGEPAGE` | NOT SET | defaultless boolean, absent from defconfig (`mm/Kconfig:817`) |

The practical effect is that the reference build can mount ext4 and tmpfs directly, while XFS, btrfs, FUSE, and overlayfs support exists in the source tree but is not compiled unless the corresponding tristate is enabled. The optional features cited in the mount paths — fs-verity, Unicode casefolding, and transparent huge pages — are likewise not compiled in the reference build, so the conditional branches guarded by `CONFIG_FS_VERITY`, `CONFIG_UNICODE`, and `CONFIG_TRANSPARENT_HUGEPAGE` describe source behavior rather than active mounts. The enabling chain for tmpfs is the one that is easy to get wrong: there is no `CONFIG_TMPFS=y` line in the defconfig, but the i915 driver selects it, so `CONFIG_TMPFS` is enabled and tmpfs mounts work. Reading the defconfig alone would give the opposite and incorrect answer.

## 21.13 Further reading

The official documentation in the 6.18 source tree that matches this chapter is `Documentation/filesystems/ext4/index.rst` for ext4, `Documentation/filesystems/xfs/index.rst` for XFS, `Documentation/filesystems/btrfs.rst` for btrfs, `Documentation/filesystems/tmpfs.rst` for tmpfs, `Documentation/filesystems/fuse/fuse.rst` for FUSE, and `Documentation/filesystems/overlayfs.rst` for overlayfs. `Documentation/filesystems/vfs.rst` describes the generic model that chapter 18 owns and that this chapter consumes. These documents describe user-visible behavior and mount options; the kernel-relative source paths cited throughout this chapter remain the authority for the implementation.
