# Chapter 18: Virtual filesystem

This chapter gives a source-verified, code-level account of the virtual filesystem (VFS) on x86-64 in Linux 7.4. It explains the object graph that connects a mounted filesystem to an open file descriptor, the caches that make repeated name resolution cheap, the new mount API that separates filesystem construction from mount installation, the pathname walker that turns a string into a `struct path`, idmapped mounts, and the locking layer that sits between `fcntl()`/`flock()` and filesystem-specific lock managers. The chapter deliberately stops before dirty-page writeback: ownership of `balance_dirty_pages()` and dirty folio flushing belongs to [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md). This chapter owns invariant C7, the file abstraction as named byte streams reconciling speed with persistence, and consumes no other conceptual-spine invariant whose owner is a separate chapter.

Validated against: Linux 7.4 (x86_64)

## 18.1 One set of objects for many storage models

A UNIX-like system wants a single namespace in which a regular file, a directory, a device node, a pipe, and a network filesystem all have names. It also wants system calls such as `open()`, `stat()`, `read()`, `mmap()`, and `fcntl()` to behave consistently even though the backing implementation may be a disk filesystem, a synthetic kernel filesystem, a network client, or a special-purpose in-memory tree. The VFS is the layer that makes this possible. It defines a small set of in-memory object types and operation tables, and it requires each filesystem to adapt its own representation to those types.

> **Concept owner (C7):** At the operating-system level, the file abstraction turns devices and other backing stores into named byte streams addressed through one namespace and a consistent set of operations, while caching and writeback reconcile the speed of memory with the durability of persistent storage. The 7.4 VFS object graph, caches, pathname walker, mount API, and locking layer below implement the naming and object-model half of this invariant; its writeback half is covered in the page-cache and writeback chapter.

The central object types are easy to name but subtle in their relationships. A `struct super_block` represents an instance of a mounted filesystem. A `struct inode` represents a filesystem object such as a file or directory. A `struct dentry` represents a name for an object in a directory hierarchy. A `struct vfsmount` carries the mount-visible view of a mounted tree, while the private `struct mount` links that view into a namespace. A `struct file` represents an open instance of a path, and a `struct path` is the pair of a dentry and the mount through which that dentry is reached.

The distinction between inode and dentry is fundamental. The inode answers “what is this object?”; the dentry answers “what is it called here?” Hard links make the distinction visible: two directory entries in different directories can point to the same inode. Mounts make it visible again: the same dentry can be reached through different mounts with different flags. An open file is a still narrower object: it carries its own offset, access mode, flags, credentials, and private data even when many processes refer to the same inode.

The VFS also centralizes policy. Permission checks, path traversal rules, mount flags, cache coherence, lock accounting, and user-visible identifier translation are not left independently to every filesystem. Filesystems supply methods such as `lookup`, `create`, `open`, and `lock`, but the VFS decides when those methods are called and maintains the invariants around them. That is why the VFS is not merely a set of headers: `fs/namei.c`, `fs/dcache.c`, `fs/inode.c`, `fs/namespace.c`, `fs/fsopen.c`, `fs/locks.c`, and `fs/mnt_idmapping.c` are executable policy engines compiled into the kernel.

**A concrete VFS scenario.** Suppose a user runs `cp /mnt/data/file /tmp/copy`. The command knows two strings; the kernel must turn each into a file, move bytes from one to the other, and do so without knowing whether `/mnt/data` and `/tmp` live on the same disk, on different disks, or on a network server. Three Unix interface facts make the scenario concrete. First, a pathname is resolved component by component starting from the process's root directory (a leading `/`) or current working directory; each directory is itself a file whose contents bind names to objects. Second, `open()` returns a small integer descriptor that refers to an *open instance* of a path, not to the pathname itself. Third, `read()` and `write()` act on that open instance and advance a current byte position. The six VFS objects named above are the in-memory machinery that connects those user-visible facts to a concrete filesystem.

**Opening the source.** `path_openat()` at `fs/namei.c:5007` allocates a `struct file` with `alloc_empty_file()`, capturing the caller's credentials in `f_cred`, and calls `path_init()` to obtain the starting `struct path`: a dentry plus the `struct vfsmount` through which that dentry is reached. `link_path_walk()` walks `mnt` and `data` one component at a time through `walk_component()` at `fs/namei.c:2276`. For each intermediate component the walker first asks the dcache: `lookup_fast()` at `fs/namei.c:1854` calls `__d_lookup_rcu()` in RCU mode or `__d_lookup()` otherwise (lines 1865 and 1889). A hit avoids touching the filesystem; a miss calls `lookup_slow()` at line 1940 → `__lookup_slow()` at line 1904, which takes the parent inode's `i_op->lookup` at line 1930 and may read a directory block or send a request to a server. `lookup_open()` at `fs/namei.c:4448` is the separate final-component path invoked by `open_last_lookups()` at line 4784 for `open()`. A dentry therefore answers “what is this object called here?”; the inode it points to answers “what is this object?”. The trailing `struct path` retains the mount as well as the dentry, because the same dentry can be reached through mounts with different flags or identifier mappings. `open_last_lookups()` at `fs/namei.c:4752` handles the final component `file`, then `do_open()` at `fs/namei.c:4807` applies policy before the filesystem is asked to open anything. `may_open()` at `fs/namei.c:4248` inspects the inode's file type and calls `inode_permission()` at `fs/namei.c:628`, which checks superblock-level rules, immutable-file and unmapped-identifier restrictions, filesystem permission hooks, device cgroup policy, and LSM policy. Only then does `vfs_open()` reach `do_dentry_open()` at `fs/open.c:939`, which binds `f->f_inode = inode`, `f->f_mapping = inode->i_mapping`, and `f->f_op = fops_get(inode->i_fop)`, takes read access, and sets `FMODE_ATOMIC_POS` for regular files and directories. The syscall layer installs the resulting `struct file` in the caller's descriptor table; [06-system-calls-and-entry.md](06-system-calls-and-entry.md) owns that descriptor boundary. From this point on, the dcache is no longer on the data path: the descriptor leads straight to the `struct file`.

**Reading the source.** `read(fd, buf, count)` starts from the descriptor table and, for a regular file, uses `fdget_pos()` at `fs/file.c:1406` to obtain the `struct file` and take `f_pos_lock` when the open file can be shared (`file_needs_f_pos_lock()` at `fs/file.c:1377`). `vfs_read()` at `fs/read_write.c:534` checks `FMODE_READ` and `FMODE_CAN_READ`, validates the user buffer with `access_ok()`, checks position, LSM, and notification with `rw_verify_area()`, clamps the count to `MAX_RW_COUNT`, and dispatches through `file->f_op`: either `f_op->read` directly or `new_sync_read()` wrapping a `struct kiocb` and `struct iov_iter` around `f_op->read_iter`. The filesystem method receives the current `f_pos` and advances it by the bytes actually read. `f_mapping`, pointing at the inode's `i_mapping`, is the address space where cached pages of this file live; the handoff from that address space to disk blocks and writeback is [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md). Notice how little of the VFS object graph a steady-state read touches: `f_op`, `f_mapping`, and `f_pos` on the `struct file` are enough, which is exactly why the open file exists as a separate object from the dentry and inode.

**Creating the destination.** `cp` then calls `open("/tmp/copy", O_WRONLY|O_CREAT|O_TRUNC, mode)`. Pathname resolution walks `/tmp` to its dentry and inode; `open_last_lookups()` now sees `O_CREAT` and takes the parent directory's inode lock before calling `lookup_open()` at `fs/namei.c:4448`. `d_lookup()` at line 4487 looks for `copy` in the dcache; if absent, `d_alloc_parallel()` inserts a dentry in lookup state so concurrent lookups wait on it rather than race, and `i_op->lookup` may leave it negative — a cached record that the name does not exist, with no inode. `lookup_open()` first tries the parent inode's `i_op->atomic_open` if the filesystem provides one; otherwise it calls `i_op->lookup` and, for a still-negative dentry with `O_CREAT`, passes that same in-lookup dentry to `create()` (`dir_inode->i_op->create`) at `fs/namei.c:4582`, where the filesystem allocates an inode and instantiates the dentry in place rather than replacing it. The same VFS-to-filesystem boundary appears in `vfs_create()` at `fs/namei.c:4194`, used by `mknod`-style regular-file creation and by stacking or server filesystems: `may_create()`, mode preparation under the mount's identifier map, an LSM `security_inode_create()` check, and then `dir->i_op->create`. `do_open()` sees `FMODE_CREATED`, skips the write-permission check and `O_TRUNC` because the file is new, and runs `may_open()` plus `vfs_open()` → `do_dentry_open()` to install `f_op` and `f_mapping` on the destination `struct file`. If `/tmp/copy` already existed, `do_open()` would instead take `mnt_want_write()` and call `handle_truncate()` at `fs/namei.c:4307` to shrink it.

**Writing and closing.** The destination descriptor leads to its own `struct file`, with `f_pos` starting at zero and `f_mapping` pointing to the new inode's `i_mapping`. `vfs_write()` at `fs/read_write.c:647` mirrors `vfs_read()`: access checks, `rw_verify_area()`, count clamping, `file_start_write()` freeze protection, and dispatch to `f_op->write` or `new_sync_write()` around `f_op->write_iter`. The filesystem copies the bytes into the file's address space; at this point `cp` has transferred bytes through the VFS, but nothing in the scenario has forced them to stable storage. `close()` removes the descriptor from the table and calls `filp_flush()` at `fs/open.c:1541`, which invokes `f_op->flush` if the filesystem provides one and removes POSIX record locks owned by that open file, then drops the `struct file` reference through `fput_close_sync()`; when the last reference goes away, `f_op->release` runs. Dirty-page flushing remains the responsibility of writeback in [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md), which is why a program that needs durability calls `fsync()` before closing.

**Hard links: two names, one inode.** If the user next runs `ln /mnt/data/file /mnt/data/alias`, pathname resolution reaches the parent directory and calls `vfs_link()` at `fs/namei.c:5904` with the source dentry, the target directory inode, and the new name's dentry. That creates a second dentry whose `d_inode` is the same inode, adds it to the inode's `i_dentry` alias list, and asks the filesystem's `dir->i_op->link` to increment `i_nlink`; it does not allocate a second inode or a second `struct file`. `vfs_link()` rejects a target directory whose `i_sb` differs from the inode's superblock with `-EXDEV`, which is the concrete reason hard links cannot cross filesystem boundaries: an inode belongs to one superblock. Both names see the same contents and metadata, and unlinking one name only decrements `i_nlink` while the inode stays alive until the link count and all open references reach zero.

**Mounts: one dentry under different paths.** Mounting a filesystem at `/mnt/data` attaches a `struct mount` (with its embedded `struct vfsmount`) into the namespace tree, and `struct path` pairs that mount with the mounted root dentry while carrying the mount's flags and identifier map. A bind mount makes the point clearer: `do_loopback()` at `fs/namespace.c:3137` resolves the old path, `__do_loopback()` calls `clone_mnt()` at `fs/namespace.c:1329` with `old_path->dentry` as the new root, and `graft_tree()` (`fs/namespace.c:2962`) calls `attach_recursive_mnt()` at `fs/namespace.c:2655`, which installs the cloned mount under another parent. The bind-mounted view points at the same dentry and superblock, but through a distinct `struct mount`, so read-only or identifier-mapping flags can differ between two paths that lead to the same object. Inode and dentry answer “which object and which name”; mount and path answer “through which mounted view is that name reached”.

**Two opens: two offsets.** Finally, if two processes (or `cp` and another reader) open `/mnt/data/file` separately, pathname resolution ends at the same dentry and inode, but each `open()` allocates its own `struct file` with its own `f_pos`, `f_flags`, and `f_cred`. One reader at byte 4096 does not move the other reader's position; `dup()` of a descriptor is different, because it creates another descriptor referring to the *same* `struct file` and therefore shares `f_pos`. [06-system-calls-and-entry.md](06-system-calls-and-entry.md) covers the descriptor table and duplication semantics; the VFS's contribution here is the `struct file` that makes “one path, several independent open states” expressible. Together with `cp`'s two descriptors, this closes the loop: a superblock identifies the mounted filesystem, inodes identify the objects, dentries give them names, mounts and paths place those names in a namespace, and open files carry per-open I/O state.

### 18.1.1 The reference build and the scope of this chapter

The source of truth is the Linux 7.4 source tree. The reference configuration is the upstream `arch/x86/configs/x86_64_defconfig`, not a distribution configuration. The build system anchors are explicit: `fs/Makefile:10-19` compiles `namei.o`, `dcache.o`, `inode.o`, `namespace.o`, `fsopen.o`, `fs_context.o`, and `mnt_idmapping.o` unconditionally as part of `obj-y`; `fs/Makefile:34` compiles `locks.o` only when `CONFIG_FILE_LOCKING` is enabled. `CONFIG_FILE_LOCKING` is defined at `fs/Kconfig:114-116` as a Boolean with `default y`, and it is not named in the defconfig, so its reference-build state is enabled by its Kconfig default.

This chapter uses only relative links to chapter files of this book, so the cross-references remain valid in the rendered book. It consumes the file-descriptor object model developed in [06-system-calls-and-entry.md](06-system-calls-and-entry.md): a successful `open()` ultimately installs a `struct file` in the caller’s descriptor table, and later `read()`, `write()`, `fcntl()`, and `close()` system calls act through that descriptor. It also consumes the address-space machinery introduced for process mappings in [15-process-address-space.md](15-process-address-space.md); a `struct file` carries `f_mapping`, which is an `struct address_space`, and that is the bridge by which `mmap()` reaches filesystem-backed pages. The full page-cache and writeback half of that bridge is covered in [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md).

The chapter’s output is a canonical vocabulary that later chapters can use without redefining the object graph. Later chapters use the same names when they discuss block I/O, concrete filesystems, descriptor-based asynchronous I/O, and namespace isolation. In particular, [20-block-layer.md](20-block-layer.md) starts from filesystem requests, [21-filesystems.md](21-filesystems.md) fills in filesystem-specific methods, [22-file-io-and-io-uring.md](22-file-io-and-io-uring.md) operates on installed descriptors and files, and [26-namespaces-and-cgroups.md](26-namespaces-and-cgroups.md) returns to mount and user namespaces as isolation primitives.

## 18.2 The VFS object graph

### 18.2.1 A map of the objects

The following diagram shows the ownership and reference relationships that matter most for this chapter. It is not a UML ownership tree: some arrows are pointers, some are cache links, and some are namespace links. The important point is that no single object contains all the state needed to resolve a path or service an I/O operation.

```mermaid
flowchart TB
    SB["struct super_block<br/>s_root, s_inodes, s_op"]
    FAT["struct file_system_type<br/>init_fs_context, mount"]
    CTX["struct fs_context<br/>fs_type, root, user_ns, cred"]
    INO["struct inode<br/>i_sb, i_mapping, i_op, i_dentry"]
    DENT["struct dentry<br/>d_parent, d_inode, d_sb, d_children"]
    VFSM["struct vfsmount<br/>mnt_root, mnt_sb, mnt_flags, mnt_idmap"]
    MNT["struct mount<br/>mnt_parent, mnt_mountpoint, mnt_child"]
    NS["struct mnt_namespace<br/>root, list of mounts"]
    PATH["struct path<br/>mnt, dentry"]
    FILE["struct file<br/>f_path, f_inode, f_op, f_mapping, f_pos"]
    FD["descriptor table<br/>fd -> struct file"]
    AS["struct address_space<br/>host, i_pages, a_ops"]
    FLC["struct file_lock<br/>c, fl_start, fl_end, fl_ops"]

    FAT -->|"init_fs_context / get_tree"| CTX
    CTX -->|"root dentry"| SB
    SB -->|"s_root"| DENT
    SB -->|"s_inodes"| INO
    DENT -->|"d_inode"| INO
    DENT -->|"d_children / d_parent"| DENT
    INO -->|"i_dentry aliases"| DENT
    INO -->|"i_mapping"| AS
    VFSM -->|"mnt_root"| DENT
    VFSM -->|"mnt_sb"| SB
    MNT -->|"embedded mnt"| VFSM
    MNT -->|"mnt_parent / mnt_child"| MNT
    NS -->|"namespace mount tree"| MNT
    PATH -->|"mnt"| VFSM
    PATH -->|"dentry"| DENT
    FILE -->|"f_path"| PATH
    FILE -->|"f_inode"| INO
    FILE -->|"f_mapping"| AS
    FD -->|"installed descriptor"| FILE
    FLC -->|"flc_file / inode context"| FILE
    FLC -->|"owner / range"| INO
```

The diagram reflects the actual definitions. `struct address_space` is at `include/linux/fs.h:472`, `struct inode` at `include/linux/fs.h:765`, and `struct file` at `include/linux/fs.h:1260`. In 7.4 the superblock definition has its own header, `struct super_block` at `include/linux/fs/super_types.h:142`, which `include/linux/fs.h` includes. `struct dentry` is defined in `include/linux/dcache.h:93`, not in `include/linux/fs.h`. `struct path` is at `include/linux/path.h:8`; `struct vfsmount` is at `include/linux/mount.h:58`, with `mnt_idmap` at `include/linux/mount.h:62` and the `mnt_idmap()` accessor at `include/linux/mount.h:65`. The private mount object is `struct mount` at `fs/mount.h:52`, and it is distinct from the public `struct vfsmount` embedded within it.

### 18.2.2 Superblock and filesystem type

A `struct super_block` is the in-memory instance of one mounted filesystem. Its first field is `s_list`, linking it into the global superblock list. It carries `s_dev`, `s_blocksize_bits`, `s_blocksize`, `s_maxbytes`, `s_type`, `s_op`, `s_flags`, `s_iflags`, `s_magic`, and `s_root`. The `s_op` pointer is a `const struct super_operations *`, the principal table for inode allocation, destruction, syncing, and superblock-level control. The `s_root` dentry is the root of this filesystem instance, but it is not itself a mount: a mount additionally supplies a `struct vfsmount` and a place in a mount namespace.

The `struct file_system_type` is the registered driver-level description. The new mount API uses its `init_fs_context` method to create a `struct fs_context`, defined at `include/linux/fs_context.h:90`, rather than parsing a monolithic option string into a superblock immediately. The context includes `ops`, `fs_type`, `fs_private`, `root`, `user_ns`, `net_ns`, `cred`, `source`, `security`, `s_fs_info`, `sb_flags`, and `sb_flags_mask`. This object is the temporary configuration vessel for both superblock creation and reconfiguration. Its `root` field, when set, identifies the mountable root and indirectly the superblock.

### 18.2.3 Inode, dentry, and alias relationships

`struct inode` begins with fields carefully chosen for common operations: `i_mode`, `i_opflags`, `i_uid`, `i_gid`, `i_flags`, `i_op`, `i_sb`, and `i_mapping`. The inode’s position in the object graph is expressed by `i_sb` and `i_mapping`; its identity is expressed by `i_ino` and the superblock; its hashed cache identity and aliases are expressed by fields farther down the structure. The POSIX ACL pointers `i_acl` and `i_default_acl` are conditional on `CONFIG_FS_POSIX_ACL`. In the reference build that hidden symbol is selected by `CONFIG_EXT4_FS_POSIX_ACL=y`; the defconfig lines `234-235` set `CONFIG_EXT4_FS=y` and `CONFIG_EXT4_FS_POSIX_ACL=y`. It is therefore enabled in the reference build, although `CONFIG_FS_POSIX_ACL` itself is not written as a literal defconfig line.

`struct dentry` at `include/linux/dcache.h:93` carries `d_flags`, `d_seq`, `d_hash`, `d_parent`, `d_name`, `d_inode`, `d_op`, `d_sb`, `d_lockref`, `d_lru`, `d_sib`, and `d_children`. A positive dentry has a non-NULL `d_inode`; a negative dentry records that a particular name was looked up and found absent. Negative dentries are a cache of failures, and their removal is as important as their creation because a stale negative dentry would hide a newly created file.

The inode-to-dentry link is many-to-one. `d_inode` points from a name to an object, while the inode maintains an alias list of dentries through its `i_dentry` list. This is what makes hard links natural in the VFS: two dentries can have the same `d_inode`, and both appear in the inode’s alias list. The dentry also has a `d_sb` field because a dentry tree belongs to a superblock instance. A dentry never migrates between superblocks: crossing into a mounted filesystem selects a dentry that belongs to the mounted superblock and its `d_sb`, while a bind mount or another mount of the same tree keeps the same dentry and superblock and only changes the mount object used to reach them.

### 18.2.4 Path, mount, and open file

A `struct path` is deliberately small: `mnt` and `dentry`. Almost every pathname operation reduces to producing such a pair under the appropriate locking. The dentry identifies the object in a filesystem tree; the mount identifies which instance of that tree is in scope and which flags and identifier mapping apply.

`struct vfsmount` is the public part of a mount visible to generic code. It contains `mnt_root`, `mnt_sb`, `mnt_flags`, and `mnt_idmap`. The private `struct mount` at `fs/mount.h:52` embeds that public object in field `mnt` and adds the namespace structure: `mnt_parent`, `mnt_mountpoint`, `mnt_hash`, `mnt_node`, `mnt_mounts`, `mnt_child`, `mnt_devname`, `mnt_list`, propagation lists, and namespace bookkeeping. Code that manipulates mount topology uses `struct mount`; code that only needs the mounted tree view uses `struct vfsmount`.

A `struct file` is produced after a path has been resolved and opened. Its front fields include `f_lock`, `f_mode`, `f_op`, `f_mapping`, `private_data`, `f_inode`, `f_flags`, `f_iocb_flags`, `f_cred`, and `f_owner`; `f_path` is the path through which the file was opened. `f_op` is the `struct file_operations` table that supplies `read`, `write`, `mmap`, `unlocked_ioctl`, `lock`, and related methods. `f_mapping` normally points to the inode’s `i_mapping`, so page cache and memory-mapping operations operate on the inode’s address space rather than on a private copy per opener.

This is the handoff to descriptor semantics. The descriptor table contains integer indices that refer to `struct file` objects; the file object contains the durable open state. Duping a descriptor creates another reference to the same `struct file`; opening the same path twice creates two distinct files with independent offsets and flags. [06-system-calls-and-entry.md](06-system-calls-and-entry.md) explains how syscall entry reaches the descriptor table; this chapter explains how the descriptor’s file was obtained and what it points to.

### 18.2.5 Operation tables and the division of labor

The object graph is useful only because each object has an associated operation table. A `struct super_block` carries `s_op`, a `const struct super_operations *`, for superblock-level allocation, destruction, syncing, and inode writeback callbacks. A `struct inode` carries `i_op`, a `const struct inode_operations *`, for operations whose subject is a filesystem object: lookup, create, mkdir, rename, link, unlink, setattr, and permission-like helpers. A `struct dentry` carries `d_op`, a `const struct dentry_operations *`, for dentry-specific hashing, comparison, revalidation, and release. A `struct file` carries `f_op`, a `const struct file_operations *`, for operations on an open instance: read, write, iterate, poll, mmap, ioctl, lock, flush, and release. An `struct address_space` carries `a_ops`, a `const struct address_space_operations *`, for page-cache and mapping operations.

These tables are not redundant. Consider a pathname ending in a regular file. Directory lookup is governed by the parent inode’s `i_op->lookup`, dentry coherence may consult `d_op->d_revalidate`, final open is governed by the resulting file’s `f_op->open`, and later mapped I/O uses `a_ops` through `f_mapping`. The VFS’s job is to call each method with the right object, lock state, credentials, and identifier map. A filesystem’s job is to implement the storage-specific part without reimplementing global pathname rules.

The operation tables also explain why the VFS can support both local and remote filesystems. A local filesystem may complete `lookup` by reading a directory block. A network filesystem may send a request to a server and return a dentry whose validity is time-limited. The generic walker sees only the method result and the dentry flags; it can retry, revalidate, or fall back without knowing the transport. That is the practical meaning of calling the VFS an abstraction layer. This is the same abstraction boundary that [21-filesystems.md](21-filesystems.md) crosses from the other side.

### 18.2.6 Reference-count discipline

Nearly every object in the diagram has a lifetime independent of the object that points to it. A dentry may outlive a single lookup because it is cached; an inode may outlive all dentries because it is cached and still referenced by an open file; a mount may outlive the pathname used to create it; an open file may outlive the process that opened it because another process inherited the descriptor. Reference counts and explicit release functions are therefore part of the API contract.

The path helpers reflect this discipline. `path_get()` takes references on both `path->mnt` and `path->dentry`; `path_put()` at `include/linux/path.h:14` releases both. `struct file` carries its own reference count in `f_ref`, and descriptor operations use file-specific get and put helpers. Dentries use `dget()` and `dput()`; inodes use ` iget()` and `iput()` variants; mounts use `mntget()` and `mntput()`. The internal helpers sometimes combine a count increment with an already-held lock, as `dget_dlock()` does in `d_alloc()`, because taking the same lock twice would be wrong or inefficient.

RCU complicates this picture. An RCU path walk can use an object without a conventional reference because the RCU read-side critical section prevents reclamation. But a dentry found in RCU mode is not automatically safe to use after the critical section ends. `lookup_fast()` documents this precisely: in RCU mode the dentry carries no reference and must be legitimized before use; in non-RCU mode it carries a reference that the caller must eventually put. The `-ECHILD` retry path is the mechanism that moves a walk from the optimistic RCU world into the refcounted world.

### 18.2.7 Cached state versus authoritative state

It is tempting to read the VFS caches as authoritative copies of filesystem metadata. They are not. The authoritative state may be on disk, on a remote server, or generated by a synthetic filesystem at lookup time. The dcache and inode cache are performance structures whose contents are valid only under rules enforced by the VFS and the filesystem.

This distinction appears in several places. A negative dentry is valid until something calls `d_invalidate()` or a creating operation replaces it. A positive dentry may be stale for a network filesystem until `d_revalidate()` confirms it. An inode’s fields may be current in cache while the on-disk copy is not yet written; writeback ownership is deliberately outside this chapter. A mount’s flags may be locked against clearing by namespace policy even if a later attribute request omits them. Treating cached structures as authoritative would break all of these cases.

The source comments repeatedly emphasize this. `d_lookup()` retries around `rename_lock` because a false negative is possible. `iget_locked()` retries if an inode was unhashed while the caller waited. `lookup_fast()` falls back when sequence validation fails. `do_filp_open()` retries an RCU open as a normal open and then as a revalidating open. These are not accidental complications; they are the protocols that let a fast cache coexist with concurrent mutation.

## 18.3 The dentry cache

### 18.3.1 Why dcache is a cache, not a directory index

The dentry cache, or dcache, caches name-to-object relationships. It is not a replacement for the directory data stored by a filesystem. A filesystem directory may be a linear list, a hash tree, a B-tree, or a remote lookup protocol; the dcache stores the results of name resolution in a common form so that the next lookup of the same name can avoid repeating that work. It also caches negative results: if a name is known not to exist, a subsequent failed lookup can return quickly until the cache entry is invalidated.

The cache must satisfy several competing demands, and each demand shapes the fields and locks in `struct dentry`. Lookup must be fast enough that path traversal does not become the bottleneck. Rename and unlink must be reflected immediately enough that stale names are not returned. Memory pressure must be able to reclaim unused dentries. Reference counting must interact correctly with open files, current working directories, mount roots, and filesystem-specific caches. The implementation in `fs/dcache.c` uses hash lists, per-dentry locks, a rename seqlock, an LRU list, RCU-protected lookups, and a careful split between fields touched under RCU and fields touched under reference-counted access.

The `d_flags` field records states such as whether the dentry is hashed, negative, in lookup, on the LRU list, or has filesystem-specific hash and comparison operations. `d_seq` is a seqlock used to validate RCU walks. `d_lockref` combines a spinlock and reference count. `d_hash` links the dentry into a hash bucket; `d_sib` links it into the parent’s children; `d_children` is the head of that child list; `d_alias` links it into the inode’s alias list. These fields are not incidental implementation details: they are the mechanisms by which lookup, rename, reclaim, and invalidation interoperate.

### 18.3.2 Allocating and instantiating dentries

`d_alloc()` at `fs/dcache.c:2050` is the simple creation path. It calls the internal `__d_alloc()` to initialize a dentry for a superblock and name, then takes the parent’s `d_lock`, sets `d_parent` with `dget_dlock(parent)`, and inserts the new dentry at the head of `parent->d_children`. This establishes the tree link before the dentry has an inode. A newly allocated dentry is therefore neither positive nor necessarily usable for open until a lookup fills it in.

A lookup that may race with another lookup of the same name uses `d_alloc_parallel()` rather than plain `d_alloc()`. The open path uses this in `lookup_open()`: if `d_lookup()` returns no dentry, it calls `d_alloc_parallel()` and then checks `d_in_lookup(dentry)`. A dentry in lookup acts as a placeholder: one thread performs the filesystem’s `i_op->lookup()` while others wait or join, and `d_lookup_done()` marks completion. This avoids duplicate filesystem lookups for the same name and prevents a negative placeholder from being mistaken for a settled negative cache entry.

Instantiation is the transition from a name-only dentry to a positive dentry. `d_instantiate()` at `fs/dcache.c:2290` checks that the dentry is not already on an alias list, calls `security_d_instantiate()`, takes the inode’s `i_lock`, and invokes the internal `__d_instantiate()` to set the inode and type under `d_seq`. The caller is responsible for having taken the appropriate inode reference before calling it. The comment in the source is explicit: this function turns negative dentries into full members of the dcache. Filesystems commonly use `d_instantiate_new()` when creating a new inode so that lockdep annotation and clearing of `I_NEW` happen in the correct order.

### 18.3.3 Looking up a name

`d_lookup()` at `fs/dcache.c:2675` is the ordinary reference-counted lookup. It loops around `rename_lock`: it begins a sequence count, calls `__d_lookup()` at `fs/dcache.c:2705`, and retries if a rename occurred. The retry closes a race in which an unrelated rename could move hash buckets while the lookup was in progress and cause a false negative. `__d_lookup()` itself walks the hash bucket under RCU, compares the hash, takes each candidate’s `d_lock`, checks the parent, checks that the dentry is still hashed, and compares the name. On success it takes a reference.

The RCU fast path used by pathname walking is `__d_lookup_rcu()`. It returns a dentry without taking a normal reference, relying on the caller’s RCU read-side critical section and subsequent sequence validation. `lookup_fast()` in `fs/namei.c` uses it when `LOOKUP_RCU` is set; if no dentry is found, the walker must leave RCU mode with `try_to_unlazy()` before retrying. If the parent sequence changes, the walker returns `-ECHILD`, which is an internal signal to restart the walk in a non-RCU mode rather than a user-visible lookup failure.

Cache coherence is handled through `d_revalidate()`. Network filesystems and other dynamic filesystems may need to ask the server or refresh attributes before trusting a cached dentry. `lookup_fast()` calls `d_revalidate()` after finding a dentry. If revalidation fails in RCU mode, the walker leaves RCU mode and retries revalidation with a stable reference. If it returns zero, the dentry is invalidated and dropped. This flow is why the comments in `fs/namei.c` describe the fast lookup as lockless but racy: correctness comes from sequence checks and fallback, not from pretending races do not exist.

### 18.3.4 Release, invalidation, and rename

`dput()` at `fs/dcache.c:1066` releases a dentry reference. The implementation is more involved than a decrement because a dentry with no users may still need filesystem-specific deletion, and reclaiming one dentry may make its parent reclaimable too. The code uses `fast_dput()` for the common case, then a loop over `lock_for_kill()` and `__dentry_kill()` for the slow path, avoiding deep recursion so that unlinking a long path cannot overflow the kernel stack. The comments in the source describe this as hand-rolled tail recursion.

Dentries that are not immediately killed can be placed on the LRU list for reclaim under memory pressure. Negative dentries are especially numerous in workloads that repeatedly probe absent names, so the shrinker paths account for them separately. The exact decision to retain a dentry considers flags such as `DCACHE_LRU_LIST`, `DCACHE_SHRINK_LIST`, and filesystem callbacks. The goal is to keep useful cached names while allowing memory to be recovered.

Rename updates the dcache through `d_move()` at `fs/dcache.c:3348`. It takes `rename_lock` with `write_seqlock()`, calls `__d_move()`, and releases the sequence lock. `__d_move()` updates hash and parent-child links and handles conflicts with the target dentry. The sequence lock is what allows `d_lookup()` to detect that a rename may have invalidated a racy lookup. This is a good example of the VFS pattern: a filesystem performs the durable namespace change, and the VFS maintains the derived in-memory name graph consistently alongside it.

### 18.3.5 Sequential cache growth and shrink boundaries

The dcache grows as a side effect of successful and failed lookups. A process that resolves a deep path creates or touches one dentry per component; a workload that probes many absent names creates negative dentries. Growth is bounded by reclaim, but the kernel does not try to keep the cache minimal. A warm dcache can save thousands of filesystem lookups per second, so the shrinker treats cached dentries as reusable memory rather than garbage. A compiler build, for example, repeatedly looks up the same header names and object directories; a package manager may repeatedly probe names that do not exist. Both patterns benefit from different parts of the cache.

The per-CPU counters `nr_dentry` and `nr_dentry_negative` visible near allocation reflect this accounting. When a dentry is placed on the LRU list, it can be selected later by the shrinker; when it is actively referenced, it is removed from reclaim consideration. The flags `DCACHE_LRU_LIST` and `DCACHE_SHRINK_LIST` distinguish states that look similar but have different locking and accounting rules. The code comments in `dput()` and the list-management helpers are explicit about not putting unreferenced dentries that are not yet on a hash chain onto the unused list, because immediate destruction is preferable.

This design also affects rename. A dentry that is merely cached can be moved or replaced; a dentry that is an open file’s path, a process root, a mount root, or a current working directory has references that prevent destruction. The VFS does not need a separate “in use” test for every operation because the reference count encodes that fact. Filesystem-specific `d_release` callbacks run only when the object is truly being freed, allowing a filesystem to release auxiliary allocation attached to the dentry.

### 18.3.6 Why dcache and inode cache are separate caches

If every dentry contained a full copy of inode metadata, alias handling would be easy but memory use and coherence problems would be severe. If every inode contained a single name, hard links would be impossible to represent naturally. Linux chooses the normalized design: names live in dentries, metadata lives in inodes, and aliases connect them. The cost is that lookup must traverse two caches and maintain two kinds of reference; the benefit is that the natural UNIX semantics fall out of the object graph.

A lookup can end in three states. A positive dentry already points to an inode and can be reused after optional revalidation. A negative dentry records a known absence and can be reused until invalidated. A missing dentry requires allocation and a filesystem lookup. The inode cache adds a fourth dimension: when a filesystem lookup discovers an object, `iget_locked()` or a filesystem-specific equivalent may find that the inode is already cached due to a different hard link or an open descriptor.

This separation is why unlink and rename are not simple cache deletions. The VFS must remove the name relationship, drop the dentry reference, and allow inode eviction only when no aliases and no open references remain. Conversely, creating a file must allocate a dentry for the new name and an inode for the new object, then instantiate the dentry with the inode. The operations are related but deliberately distinct.

## 18.4 The inode cache

### 18.4.1 Allocation and initialization

The inode cache caches filesystem objects, not names. `alloc_inode()` at `fs/inode.c:332` first asks the superblock’s `s_op->alloc_inode()` method for an inode when the filesystem provides one; otherwise it allocates from the generic `inode_cachep` slab cache with `alloc_inode_sb()`. It then calls `inode_init_always()`. If initialization fails, the filesystem’s `destroy_inode()` and `free_inode()` hooks are used as needed. This design lets a filesystem embed the VFS inode in a larger private object while still sharing generic initialization.

Allocation alone is not publication. The comment above `alloc_inode()` warns that the inode is not yet on the superblock’s `s_inodes` list, so unmount, quotas, fsnotify, and writeback cannot yet operate on it. `inode_sb_list_add()` at `fs/inode.c:633` inserts the inode into `sb->s_inodes` under `s_inode_list_lock`. Publication into the hash table is a separate step performed by lookup helpers such as `iget_locked()`.

### 18.4.2 Hashing, lookup, and `I_NEW`

`iget_locked()` at `fs/inode.c:1472` is the classic inode-cache lookup for filesystems whose inode number uniquely identifies an object. It hashes the superblock and inode number, searches the corresponding hash bucket with `find_inode_fast()`, waits on an existing inode if necessary, and retries if the inode was unhashed while waiting. If no inode exists, it calls `alloc_inode()`, rechecks the hash under `inode_hash_lock`, sets `i_ino`, marks `I_NEW`, inserts the inode into the hash with `hlist_add_head_rcu()`, calls `inode_sb_list_add()`, and returns the inode locked and marked `I_NEW`.

The `I_NEW` state is a construction lock. The filesystem must fill in the new inode’s fields and then call `unlock_new_inode()` to clear it and wake waiters. This prevents another lookup from returning a half-initialized inode. The same pattern serves readpaths and createpaths: cache lookup is fast, but the first user of an object performs the filesystem-specific population while holding a state that tells everyone else to wait.

### 18.4.3 Eviction and superblock shutdown

`clear_inode()` at `fs/inode.c:754` prepares an inode for freeing. It checks that no pages remain in the mapping, that the private list is empty, that `I_FREEING` is set, that `I_CLEAR` is not already set, and that the inode is not on the writeback list. The comment around `i_pages` locking is important: reclaim may be removing the last folio concurrently, so the mapping must not be freed underneath it. This chapter notes the synchronization point but leaves the folio and writeback mechanics to [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md).

`evict_inodes()` at `fs/inode.c:885` walks `sb->s_inodes` during superblock shutdown and evicts every inode with zero reference count that is not already being freed or created. It moves candidates to a local dispose list and invokes the eviction path. Inodes that still have references are left alone; when their counts later drop to zero, they become immediately evictable because the superblock is no longer active. This is the cache-side complement to unmount’s filesystem-side shutdown.

The inode cache and dentry cache are tightly coupled but not identical. Dentries hold inode references; inodes maintain dentry aliases; open files hold inode and path references. Cache reclaim therefore requires careful ordering. The VFS handles that ordering centrally so that individual filesystems can focus on their own on-disk metadata.

### 18.4.4 Inode states and waiters

The inode’s `i_state` field coordinates construction, mutation, and destruction. `I_NEW` means the inode has been published in the hash table but has not yet been fully initialized; callers wait before using it. `I_FREEING` and `I_CLEAR` mark the final stages of destruction. `I_WILL_FREE` is used by writeback-related shutdown paths. `I_LRU_ISOLATING` appears in the inode LRU handling and is checked under `i_lock` in the wait path shown near `clear_inode()`. These states are not decorative: they decide whether an inode can be evicted, whether a waiter should retry, and whether a filesystem may assume stable metadata.

The wait path matters because cache lookup is inherently racy. One thread can find an inode while another is freeing it; a third can insert a replacement with the same superblock and inode number. `find_inode_fast()` and `find_inode()` variants consult `I_NEW` and `I_WILL_FREE`, and `iget_locked()` explicitly waits on the inode and checks `inode_unhashed()` afterward. If the inode disappeared, it drops its reference with `iput()` and restarts. This is the same pattern as `d_lookup()` retrying around `rename_lock`: the cache may change while the lookup is in flight, so the lookup validates and repeats.

### 18.4.5 Filesystem-specific allocation

Not every inode is a plain `struct inode`. A filesystem can define `s_op->alloc_inode()` to allocate a larger object whose first or embedded field is the VFS inode. `alloc_inode()` then calls `inode_init_always()` on that embedded object. During destruction, `destroy_inode()` handles filesystem-specific cleanup and `free_inode()` handles the final RCU-delayed free. The comment at the top of `alloc_inode()` explains why the distinction exists: an inode allocated by a filesystem may have additional state that generic slab freeing would not handle correctly.

The generic cache and filesystem-specific caches therefore cooperate rather than compete. The generic code owns hash lookup, LRU placement, state transitions, and reference accounting. The filesystem owns the concrete allocation and the interpretation of private fields. [21-filesystems.md](21-filesystems.md) describes the filesystem side; this chapter emphasizes the shared invariants.

### 18.4.6 The boundary with page cache

`struct inode` contains `i_mapping`, usually pointing to the inode’s embedded `i_data` address space. Several checks in `clear_inode()` (`fs/inode.c:754`) concern that mapping: `xa_destroy(&inode->i_data.i_pages)` tears down the xarray, followed by `BUG_ON(inode->i_data.nrpages)` and `BUG_ON(!list_empty(&inode->i_wb_list))` at `fs/inode.c:774-779`. Those checks are not explanations of writeback; they are assertions that VFS inode destruction cannot proceed while page-cache users or writeback-list links remain. The actual page-cache data structures, dirty accounting, and flushing policy are owned by [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md).

This boundary is worth making explicit because `struct address_space` is one of the canonical objects produced by this chapter. The VFS owns its placement in the object graph and its connection to files and inodes. The page-cache chapter owns its internal behavior. Cross-linking instead of duplicating avoids two chapters describing the same folio state machine with different levels of detail.

## 18.5 Pathname lookup

### 18.5.1 `struct nameidata` is the walk state

Pathname resolution is a state machine. `struct nameidata` is defined at `fs/namei.c:734` and carries `path`, `last`, `root`, `inode`, `flags`, `state`, sequence counters, `last_type`, `depth`, `total_link_count`, and a saved-link stack. It is not a public API structure; it is the walker’s scratch object for one resolution.

The `path` field is the current position. `root` is the boundary used for absolute roots, `..` handling, and scoped lookups. `last` is the current component name as a `struct qstr`; `last_type` distinguishes a normal component from `.`, `..`, and the root. `depth` counts nested symlink components. `seq`, `next_seq`, `m_seq`, and `r_seq` hold dentry, mount, and rename sequence snapshots. `total_link_count` bounds symlink traversal so that a link cycle or chain cannot consume unbounded kernel time.

### 18.5.2 Starting the walk

`path_init()` chooses the starting position. An absolute pathname jumps to the process root or the supplied lookup root. A relative pathname with `AT_FDCWD` starts from `current->fs->pwd`; otherwise it starts from the `struct file` installed at the caller’s directory file descriptor. The file-descriptor lookup uses generic descriptor helpers and checks that the directory file’s credentials and the current credentials permit the requested scoped operation. In RCU mode, `path_init()` takes `rcu_read_lock()` and snapshots sequence counters; in refcounted mode it takes a path reference with `path_get()`.

The mount and rename sequence snapshots are essential. Rename operations take `rename_lock`; mount topology changes take `mount_lock`. If either sequence changes during a walk, the walker can detect that its cached assumptions may be stale. Scoped lookups use these snapshots to ensure that `..` did not escape above the designated root during a concurrent rename or mount operation.

### 18.5.3 Component walking

`link_path_walk()` at `fs/namei.c:2589` parses and walks components up to the final one. It skips leading and repeated slashes, sets `LOOKUP_PARENT`, handles an empty path after slashes as the root case, and then loops. At each component it obtains the mount’s identifier map with `mnt_idmap(nd->path.mnt)`, calls `may_lookup()`, hashes the component into `nd->last`, and classifies it as `LAST_NORM`, `LAST_DOT`, or `LAST_DOTDOT`. Filesystems can override hashing through `d_op->d_hash` when `DCACHE_OP_HASH` is set.

For a non-final component, `link_path_walk()` calls `walk_component()` with `WALK_MORE`. For the final component of a nested symlink body or the final component in a parent lookup, it calls `walk_component()` without that flag. `walk_component()` at `fs/namei.c:2276` handles `.` and `..` through `handle_dots()`, then tries `lookup_fast()` at `fs/namei.c:1854`. If the cache lookup finds nothing, it falls back to `lookup_slow()`, which allocates or finds a dentry and invokes the filesystem’s `lookup` method. Once a dentry is obtained, `step_into()` follows mounts and symlinks as requested and updates the current path.

The flow below combines the generic walker, the dcache fast path, the filesystem slow path, and the open-specific final-component path into one view.

```mermaid
flowchart TD
    A["path_openat / path_lookupat"] --> B["set_nameidata + path_init"]
    B --> C{"absolute path?"}
    C -->|yes| D["jump to root and snapshot seq counters"]
    C -->|no| E{"dfd == AT_FDCWD?"}
    E -->|yes| F["start from current->fs->pwd"]
    E -->|no| G["start from fd_file(dfd)->f_path"]

    D --> H["link_path_walk"]
    F --> H
    G --> H

    H --> I["hash next component into nd->last"]
    I --> J{"component type"}
    J -->|dot or dotdot| K["handle_dots with scoped-root checks"]
    J -->|normal| L["may_lookup with mnt_idmap"]

    L --> M["lookup_fast: __d_lookup_rcu or __d_lookup"]
    M --> N{"dentry found?"}
    N -->|no| O["lookup_slow: dentry plus i_op->lookup"]
    N -->|yes| P["d_revalidate"]
    P -->|stale| O
    P -->|valid| Q["step_into: traverse mount or symlink"]

    O --> Q
    K --> Q
    Q --> R{"symlink to follow?"}
    R -->|yes| S["push remainder, reset to link body, count link"]
    S --> H
    R -->|no| T{"more components?"}
    T -->|yes| H
    T -->|no| U["complete_walk: leave RCU or validate seqs"]

    U --> V{"operation"}
    V -->|"path lookup"| W["return struct path"]
    V -->|open| X["open_last_lookups"]
    X --> Y["lookup_open or atomic_open or create"]
    Y --> Z["do_open: permission, truncate, f_op->open"]
    Z --> AA["install struct file in descriptor table"]
```

### 18.5.4 Completing a pure lookup

`path_lookupat()` at `fs/namei.c:2818` is the generic helper for callers that need a `struct path` but do not open a file. It calls `path_init()`, then loops through `link_path_walk()` and `lookup_last()`, where `lookup_last()` is a thin wrapper around `walk_component()` for the final component. Special flags can request descent to a mount point. On success, `complete_walk()` finishes the RCU or refcounted walk, and callers such as `do_o_path()` pass the resulting path to `vfs_open()`.

The loop shape matters. `link_path_walk()` resolves all but the final component, leaving the final component in `nd->last`; `lookup_last()` consumes it. Symlink handling can return another string, so the outer loop continues with the new pathname. This arrangement keeps symlink recursion in an explicit stack inside `nameidata` rather than in the C call stack.

### 18.5.5 Dots, roots, and scoped lookup

The special components `.` and `..` cannot be resolved by a simple dcache lookup. A dot refers to the current directory; dot-dot requires knowledge of the process root, the current mount root, and possibly a directory file descriptor used as a scoped root. `handle_dots()` in `fs/namei.c` dispatches to `follow_dotdot_rcu()` or `follow_dotdot()` depending on whether the walk is in RCU mode. For dot-dot, the walker may cross a mount boundary when the current directory is a mount root, but it must not escape a configured lookup root.

The check is stricter for `LOOKUP_IS_SCOPED`. After stepping into the parent, the walker rechecks `mount_lock.seqcount` and `rename_lock.seqcount` against the snapshots taken by `path_init()`. If either changed, it returns `-EAGAIN`. Without that recheck, a concurrent rename or mount operation could make dot-dot resolve above the caller’s designated root. This is an example of a general VFS rule: a fast path is acceptable only if the observable result can be validated against the sequence of namespace mutations.

Symbolic links add another boundary. `walk_component()` returns a link string when the resolved dentry is a symlink that the caller wants to follow. `link_path_walk()` pushes the remaining pathname onto `nd->stack`, switches to the link body, and increments `total_link_count`. The stack entry also carries a `struct delayed_call` cleanup because some link bodies are allocated or copied. If the link count exceeds the kernel limit, the walker fails rather than following an unbounded chain.

### 18.5.6 Fast and slow lookup cooperation

`lookup_fast()` is called first for ordinary components because the common case is a warm dcache. In RCU mode it calls `__d_lookup_rcu()` and records `nd->next_seq`; in refcounted mode it calls `__d_lookup()`. It then calls `d_revalidate()`. A positive result returns a usable dentry. A zero result invalidates the dentry. A negative result in RCU mode triggers `try_to_unlazy_next()` and a second revalidation with a stable reference, because a filesystem may need to sleep or take locks to decide validity.

`lookup_slow()` is the fallback. It allocates a dentry if needed and calls the parent inode’s `lookup` method. The method is responsible for finding the child inode and instantiating the dentry, or for leaving a negative dentry. The generic layer then applies `LOOKUP_CREATE` and `LOOKUP_EXCL` semantics: a negative dentry without creation intent becomes `-ENOENT`, while a positive dentry with exclusive intent becomes `-EEXIST`. This centralizes error normalization even though the filesystem performed the object lookup.

The cooperation between fast and slow paths is why dcache can be both optimistic and correct. The fast path avoids locks for most lookups; the slow path handles misses, stale entries, and filesystem-specific validation. If a rename invalidates the fast path, the walker retries. If a dentry is in lookup by another thread, the parallel dentry machinery coordinates the work. No single mechanism is sufficient alone.

### 18.5.7 Opening the final component

Opening is not merely lookup. `path_openat()` at `fs/namei.c:5007` allocates an empty `struct file` with `alloc_empty_file()`, then dispatches to `do_tmpfile()`, `do_o_path()`, or the normal path. For the normal path it calls `path_init()`, loops through `link_path_walk()` and `open_last_lookups()`, calls `do_open()` on success, and then terminates the walk. `do_filp_open()` tries first with `LOOKUP_RCU`; `-ECHILD` triggers a retry in refcounted mode, and `-ESTALE` triggers a retry with `LOOKUP_REVAL`.

`open_last_lookups()` at `fs/namei.c:4752` handles the final component. It first tries `lookup_fast_for_open()`, which discards negative dentries when `O_CREAT` is present and rejects trailing slashes for creation. On a miss without `O_CREAT`, the walk must already be out of RCU mode. With `O_CREAT`, it leaves RCU mode if needed, acquires write access to the mount when the open flags imply it, locks the parent directory exclusively for creation or shared otherwise, and calls `lookup_open()`.

`lookup_open()` at `fs/namei.c:4448` performs the subtle work. It looks in dcache, allocates a parallel dentry if needed, invokes `i_op->lookup()` for an in-lookup dentry, and revalidates cached positive dentries. If the dentry is negative and `O_CREAT` is set, it checks permission with `may_o_create()`, uses `vfs_prepare_mode()` with the mount’s identifier map, and calls `dir_inode->i_op->create()`. If the parent supports `atomic_open()`, it delegates the combined lookup-create-open operation to that method. The filesystem’s identifier-aware create method receives the `struct mnt_idmap *`, which is how idmapped mounts affect stored ownership without changing the generic lookup algorithm.

`do_open()` at `fs/namei.c:4807` completes the operation. It calls `complete_walk()` if the filesystem did not already open the file, audits the target inode, checks `O_EXCL`, directory requirements, sticky-bit creation rules, and directory semantics, computes the access mode, handles truncation, and calls the file’s `f_op->open()` when present. Only after this succeeds does `path_openat()` return a file with `FMODE_OPENED`; the caller then installs it into the descriptor table. The descriptor-table installation itself is part of the syscall layer discussed in [06-system-calls-and-entry.md](06-system-calls-and-entry.md).

## 18.6 The new mount API

### 18.6.1 Why the API is split

Older mount interfaces combined source strings, filesystem types, mount flags, and binary data in one call. The new API separates the phases so that each can be validated and secured independently. The official sequence in `Documentation/filesystems/mount_api.rst` is: create a filesystem context, parse parameters into it, validate and preprocess, get or create a superblock and mountable root, perform the mount, retrieve diagnostics if needed, and destroy the context.

The system calls reflect those phases. `fsopen()` creates a context for a named filesystem type. `fsconfig()` supplies individual parameters and commands. `fsmount()` turns a prepared context into a detached mount object represented by an `O_PATH`-like file descriptor. `open_tree()` obtains a file descriptor for an existing mount tree or a detached clone. `move_mount()` attaches or moves a mount. `mount_setattr()` changes mount attributes, including identifier mappings; `open_tree_attr()` combines opening a tree with applying attributes.

### 18.6.2 Context creation and configuration

`fsopen()` is `SYSCALL_DEFINE2` at `fs/fsopen.c:121`. It checks `may_mount()`, validates flags, copies the filesystem name, resolves a `struct file_system_type` with `get_fs_type()`, creates a context with `fs_context_for_mount()`, sets `fc->phase = FS_CONTEXT_CREATE_PARAMS`, prepares the log buffer, and returns a descriptor backed by `fscontext_fops`. The descriptor is the user’s handle for the context; it is not yet a mount.

`fsconfig()` is `SYSCALL_DEFINE5` at `fs/fsopen.c:353`. It accepts commands such as `FSCONFIG_SET_FLAG`, `FSCONFIG_SET_STRING`, `FSCONFIG_SET_BINARY`, `FSCONFIG_SET_PATH`, `FSCONFIG_SET_PATH_EMPTY`, `FSCONFIG_SET_FD`, `FSCONFIG_CMD_CREATE`, `FSCONFIG_CMD_CREATE_EXCL`, and `FSCONFIG_CMD_RECONFIGURE`. It validates the shape of each command, verifies that the descriptor really refers to a filesystem context by comparing `f_op` with `fscontext_fops`, constructs a `struct fs_parameter`, and dispatches to the context operations. Path and descriptor commands are particularly important because they let a filesystem accept a device file, a backing directory, or another object without encoding it ambiguously in a string.

### 18.6.3 Creating a detached mount

`fsmount()` is `SYSCALL_DEFINE3` at `fs/namespace.c:4653`. It checks mount permission and flags, translates `MOUNT_ATTR_*` bits into internal `MNT_*` flags, validates the atime mode, verifies that the descriptor is a filesystem context, and then calls into the internal mount-creation path. The result is a new `struct mount` whose public `vfsmount` is reachable through a file descriptor but is not yet attached to the process’s mount namespace. This detached state is what allows a later `move_mount()` call to choose the attachment point atomically.

Detachment is a security and composition feature. A privileged service can construct a mount with exactly chosen parameters, inspect or clone it, and only then place it in a namespace. It also permits one filesystem to be instantiated with parameters that refer to objects selected by descriptors rather than by global pathnames. The context structure’s `cred`, `user_ns`, and `net_ns` fields record the security and namespace environment used during construction.

### 18.6.4 Opening and moving trees

`open_tree()` is `SYSCALL_DEFINE3` at `fs/namespace.c:3407`. Internally `vfs_open_tree()` resolves the path and returns either `open_detached_copy()` for `OPEN_TREE_CLONE` or an `O_PATH` file for the existing tree. The wrapper allocates a descriptor and installs the file. `O_PATH` is useful here because the descriptor identifies a tree position without granting ordinary read/write access.

`move_mount()` is `SYSCALL_DEFINE5` at `fs/namespace.c:4795`. It resolves source and target paths with flags controlling symlink following, automounts, empty-path interpretation, placement beneath the target, and setting a propagation group. It rejects contradictory combinations such as simultaneous `MOVE_MOUNT_BENEATH` and `MOVE_MOUNT_SET_GROUP`, then dispatches to `do_move_mount()`, `do_set_group()`, or the tree-propagation path. Together, `open_tree()` and `move_mount()` support idempotent mount construction patterns: a tree can be cloned and installed without racing against another process installing the same source.

Mount flags and mount propagation are separate concerns. The `mnt_flags` field in `struct vfsmount` controls behavior such as read-only access, `nosuid`, `nodev`, `noexec`, atime updates, and symlink following. The propagation lists in `struct mount` control whether mount and unmount events are shared, made private, or sent to slaves. `move_mount()` can set a propagation group with `MOVE_MOUNT_SET_GROUP`, which is why the source validates that flag combination before resolving either path. The new API does not remove propagation complexity; it makes the operation explicit and flag-checked. A caller that simply wants a private mount can omit propagation flags, while a caller that intentionally shares a subtree must name that behavior and accept the namespace lock and cleanup rules that go with it.

### 18.6.5 Mount attributes and conditional compilation

`mount_setattr()` is `SYSCALL_DEFINE5` at `fs/namespace.c:5370`. It validates flags, converts user attributes into a `struct mount_kattr` with `build_mount_kattr()`, resolves the target path, applies the changes with `do_mount_setattr()`, and releases temporary references with `finish_mount_kattr()`. `open_tree_attr()` at `fs/namespace.c:5411` performs the same attribute construction on a tree descriptor and is especially relevant to idmapped clones.

`MOUNT_SETATTR_VALID_FLAGS` at `fs/namespace.c:4624` is `FSMOUNT_VALID_FLAGS | MOUNT_ATTR_IDMAP`. Reading the expression is important: identifier mapping is part of the valid set for these attribute system calls, while `FSMOUNT_VALID_FLAGS` itself covers read-only, nosuid, nodev, noexec, atime, nodiratime, and nosymfollow attributes. Do not infer conditional-compile polarity from code length. In this tree, the relevant object code is compiled unconditionally: `fs/Makefile:11-13` includes `namespace.o` in `obj-y`, while `fs/Makefile:18` includes `mnt_idmapping.o` in `obj-y`. File locking is the part that is conditional, through `CONFIG_FILE_LOCKING`.

## 18.7 Idmapped mounts

### 18.7.1 The problem identifier mappings solve

Filesystem objects store ownership. In the simplest case, a userspace UID maps directly to the kernel UID stored in an inode and reported back to userspace. Containers and delegated administration need a different arrangement: the same on-disk ownership may need to appear as a different range of UIDs and GIDs inside a particular mount. An idmapped mount attaches such a translation to the mount, so the same underlying superblock can be viewed with different identifier ownership without rewriting every inode.

The formal description in `Documentation/filesystems/idmappings.rst` treats an idmapping as an order-preserving translation between ranges, written `u:k:r`: upper ID `u` maps to lower ID `k` for `r` consecutive IDs. The kernel mostly works with kernel IDs of type `kuid_t` and `kgid_t`; userspace sees `uid_t` and `gid_t`. The initial user namespace has the full identity mapping `u0:k0:r4294967295`. Other user namespaces commonly have narrower mappings such as `u0:k10000:r10000`.

The documentation gives the arithmetic directly. Mapping down from upper to lower uses `id - u + k`; mapping up uses `id - k + u`. If a requested ID is not covered by the range, it is unmapped and reported to userspace as the overflow UID or GID. The same document explains that ranges can be embedded when their order structure permits translation through an intermediate namespace. This is why an idmapped mount stores a mapping object rather than a single offset: real namespace mappings may contain multiple ranges and gaps.

### 18.7.2 The VFS objects involved

`struct mnt_idmap` is defined at `fs/mnt_idmapping.c:20` and contains `uid_map`, `gid_map`, and a reference count. `struct vfsmount` has a `struct mnt_idmap *mnt_idmap` field, and the `mnt_idmap()` helper at `include/linux/mount.h:65` reads it with `READ_ONCE()`. This is why identifier mapping is a mount property rather than a superblock property: two mounts of the same filesystem may present different ownership views.

Pathname lookup and creation consult the mount mapping at the right points. `link_path_walk()` obtains `mnt_idmap(nd->path.mnt)` before `may_lookup()`. `lookup_open()` obtains it before `vfs_prepare_mode()` and before calling identifier-aware `i_op->create()`. `do_open()` obtains it for sticky-directory creation checks. These calls make permission checks and newly created ownership consistent with the mount’s view. Filesystems that do not support idmapped mounts must use the generic helpers that reject or normalize such mounts rather than silently applying a wrong mapping. The mapping is consulted both when reading an existing path and when changing it, so a rename, create, or attribute change cannot accidentally use the initial namespace while ordinary lookup used the mount namespace.

### 18.7.3 Attaching a mapping

`build_mount_idmapped()` at `fs/namespace.c:5212` parses `MOUNT_ATTR_IDMAP` requests. It returns immediately if neither `attr_set` nor `attr_clr` contains the attribute. Clearing a mapping is allowed only when the `MOUNT_KATTR_IDMAP_REPLACE` flag is set, which prevents an exposed mapping from being removed from a live mount by an arbitrary attribute change. Clearing without a replacement sets `nop_mnt_idmap`; setting a replacement uses a user namespace descriptor.

The descriptor must be a proc namespace file: `proc_ns_file()` is checked, then `get_proc_ns()` is used, and the namespace type must be `CLONE_NEWUSER`. The source also rejects the initial user namespace and requires ownership capabilities over it. The mapping is therefore derived from an already-created dedicated user namespace, not supplied as arbitrary raw ranges by `mount_setattr()`. `open_tree_attr()` sets `MOUNT_KATTR_IDMAP_REPLACE` when `OPEN_TREE_CLONE` is present, so a cloned tree can receive a different mapping without mutating the original.

### 18.7.4 Configuration state in the reference build

Idmapped-mount support is built as part of the generic VFS in Linux 7.4. A full-tree search of Kconfig, Makefiles, C sources, and headers finds no dedicated config option for it, and `fs/Makefile:18` compiles the idmapping support unconditionally. The correct description is therefore “compiled VFS support,” not “a config-gated feature.”

Creation still depends on obtaining a suitable user namespace file descriptor. `CONFIG_USER_NS` is defined at `init/Kconfig:1243-1256` as a Boolean with `default n`, is absent from `arch/x86/configs/x86_64_defconfig`, and has no selecting chain in the reference build. Its state is NOT SET.

`CONFIG_NAMESPACES` is defined at `init/Kconfig:1206-1211` and enabled by `default !EXPERT` (with no explicit defconfig line) because `EXPERT` is absent from the defconfig and `MULTIUSER` defaults to y, but that does not imply user namespaces. In the reference build, the VFS idmapping code is present, while the default-build creation path that needs a dedicated user namespace is unavailable because user namespaces are not enabled. This distinction matters: source availability, syscall compilation, and runtime usability are three different questions.

If concrete filesystem examples are discussed, their reference states must be stated exactly. A filesystem such as XFS may require `CONFIG_XFS_FS` support, and that symbol is absent in the defconfig. btrfs requires `CONFIG_BTRFS_FS`, also absent. overlayfs requires `CONFIG_OVERLAY_FS`, also absent. The VFS behavior described here does not depend on those drivers being enabled; it depends only on the generic VFS objects compiled into the kernel.

### 18.7.5 Operational consequences

Because the mapping is on the mount, path-based checks must know which mount the walker is currently in. That is why `link_path_walk()` repeatedly obtains `mnt_idmap(nd->path.mnt)` rather than using a global mapping or the creating process’s namespace alone. When the walker crosses into another mount, the current `path.mnt` changes and subsequent permission checks use the new mapping. The dentry and inode may be unchanged, but the user-visible ownership interpretation may differ.

Permission checks use kernel IDs derived through the mount mapping. Creation passes the mapping into the filesystem so that newly stored ownership matches the mount’s view. Reporting ownership to userspace uses the reverse direction. This keeps a container-style view coherent: inside the mount, files appear owned by the IDs expected inside that environment, while the underlying superblock retains kernel IDs chosen by the mapping.

Removal and replacement restrictions exist because mappings can be exposed through descriptors. `build_mount_idmapped()` permits removal only in the replace mode used by attribute application on clones. This prevents an unprivileged later `mount_setattr()` call from stripping a mapping from a mount tree that has already been handed out. The check is a good example of the new API’s overall design: descriptor capability plus explicit attribute validation, rather than implicit global state.

## 18.8 File locking

### 18.8.1 Three layers of lock semantics

The VFS locking layer sits between user-visible lock requests and filesystem-specific lock managers. At the top, `fcntl()` expresses POSIX record locks with byte ranges, and `flock()` expresses whole-file advisory locks associated with open file descriptions. At the middle, the VFS represents both with `struct file_lock`, defined at `include/linux/filelock.h:126`, and coordinates blocking, conflict detection, ownership, and cleanup. At the bottom, a filesystem may implement `f_op->lock()` for a remote lock manager; otherwise the VFS uses its local POSIX lock implementation.

`struct file_lock` begins with `struct file_lock_core c`, followed by `fl_start`, `fl_end`, `fl_ops`, `fl_lmops`, and protocol-specific unions. The core carries the type, flags, owner, file, wait queue, and list links. Keeping the common core separate lets generic list and blocking code operate uniformly while filesystems attach private data through `fl_ops` and lock managers through `fl_lmops`. `locks_alloc_lock()` at `fs/locks.c:283` allocates from a dedicated slab cache and initializes the core’s lists and wait queue. `locks_free_lock()` at `fs/locks.c:360` releases private resources and returns the object to the cache. The range fields use `loff_t`, so lock offsets are not limited to the range of a natural word on the 64-bit target.

### 18.8.2 Generic lock submission

`vfs_lock_file()` at `fs/locks.c:2516` is the dispatch point. It checks that the supplied `filp` matches `fl->c.flc_file`, then calls `filp->f_op->lock(filp, cmd, fl)` when the filesystem provides a lock method. Otherwise it calls `posix_lock_file(filp, fl, conf)`. The comment above the function is explicit about the contract for filesystem lock methods: blocking requests may return `FILE_LOCK_DEFERRED` and later call `->lm_grant()`; nonblocking requests that return deferred must complete through the callback; and the filesystem must maintain a corresponding POSIX lock so VFS cleanup can find locally held locks.

`do_lock_file_wait()` wraps this dispatch in a loop. It performs `security_file_lock()`, calls `vfs_lock_file()`, and if the result is `FILE_LOCK_DEFERRED`, waits on `fl->c.flc_wait` until the blocked list is empty or the wait is interrupted. This is where the VFS turns an asynchronous filesystem protocol into the blocking behavior expected by `F_SETLKW`.

`locks_lock_inode_wait()` at `fs/locks.c:2251` is the inode-level entry point. It switches on `FL_POSIX` versus `FL_FLOCK` in `fl->c.flc_flags` and calls `posix_lock_inode_wait()` or `flock_lock_inode_wait()`. The function is exported because filesystems and lock managers need to apply locks to an inode without going through a particular file descriptor. This distinction matters for network filesystems and for internal consistency operations.

### 18.8.3 Interaction with files and inodes

Locks are associated with open files and stored on inode-related lock contexts. POSIX record locks identify an owner and a byte range, so they can conflict with other byte ranges on the same inode. `flock()` locks are associated with the open file description and are whole-file locks. Both ultimately need the inode because two different dentries that alias the same inode must see the same lock state.

The descriptor model from [06-system-calls-and-entry.md](06-system-calls-and-entry.md) explains why `flock()` semantics are tied to the open file description: duplicating a descriptor shares the same `struct file`, while opening the path again creates a different file. POSIX lock ownership has different rules, including process association and close behavior. The VFS keeps these semantics separate in the `FL_POSIX` and `FL_FLOCK` paths rather than forcing them into one model.

### 18.8.4 Config state and conditional compilation

`CONFIG_FILE_LOCKING` is a Boolean defined at `fs/Kconfig:114-116` with `default y`. It is not explicitly present in `arch/x86/configs/x86_64_defconfig`, so the reference state is enabled by Kconfig default. `fs/Makefile:34` uses `obj-$(CONFIG_FILE_LOCKING) += locks.o`, so the locking implementation described here is compiled into the reference kernel. The help text notes that standard POSIX locking support is required by filesystems such as NFS and by `flock()`. If the option were disabled, the generic lock files would not be built; this chapter describes the enabled reference build.

### 18.8.5 Lock lifetime and conflict bookkeeping

A lock request is not a scalar state bit. It has an owner, a type, a range, a file, wait queues, and possibly filesystem-private callbacks. The core lock object is linked into per-inode lists and into blocked-request lists. When a new request conflicts with an existing lock, the VFS can attach a blocker record and wake the waiter when the conflicting lock is released. That is why `locks_init_lock_heads()` initializes four distinct link or wait structures in `file_lock_core`: a hash link, a main list, blocked requests, and blocked members.

Security is checked before dispatch. `do_lock_file_wait()` calls `security_file_lock()` with the file and lock type, so lock managers and security modules can apply policy before any filesystem-specific state changes. The callback paths also require care: a filesystem returning `FILE_LOCK_DEFERRED` must eventually call `->lm_grant()`, and the generic loop must not treat that special return value as either success or failure. The `FILE_LOCK_DEFERRED` value is an internal continuation protocol between the VFS and filesystem lock managers.

Cleanup is equally important. When a file is closed, locks associated with that open file description must be released. When a process exits, process-owned POSIX locks must be handled according to their semantics. `locks_release_private()` releases `fl_ops` and lock-manager owner references before the slab object is freed. Filesystem-specific lock managers may keep their own state, but the VFS remains responsible for the generic object’s lifetime.

## 18.9 Subsystem interactions

### 18.9.1 Descriptors and system-call entry

The VFS converts pathnames into `struct file` objects; the syscall layer manages the integer handles. Once `open()` returns a descriptor, operations such as `read()`, `write()`, `lseek()`, `fcntl()`, `mmap()`, and `close()` begin with descriptor lookup and then invoke methods through `file->f_op`. The separation gives descriptor reuse and `dup()` predictable behavior while allowing the VFS to keep open-file state in one place. See [06-system-calls-and-entry.md](06-system-calls-and-entry.md) for the entry path and descriptor-table mechanics.

### 18.9.2 Address spaces and memory mapping

`struct address_space` at `include/linux/fs.h:472` contains `host`, `i_pages`, `invalidate_lock`, `gfp_mask`, `i_mmap_writable`, `i_mmap`, `nrpages`, `writeback_index`, `a_ops`, `flags`, `wb_err`, `i_private_lock` for use by the address-space owner, and `i_mmap_rwsem` protecting `i_mmap` and `i_mmap_writable`. The `host` points back to the inode; `i_pages` stores the page-cache xarray; `a_ops` supplies address-space operations. `struct file` stores `f_mapping` so that `mmap()` and page-fault handling can reach this object quickly.

The process address-space chapter explains how a virtual memory area records its file and offset. This chapter explains how that file’s mapping is reached through the VFS object graph. It does not explain how folios are allocated, balanced, or written back. Those mechanisms are owned by [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md), including `balance_dirty_pages()` and dirty folio flushing.

### 18.9.3 Mount namespaces and user namespaces

Mount topology is part of the VFS but namespace isolation is developed in [26-namespaces-and-cgroups.md](26-namespaces-and-cgroups.md). This chapter provides the object vocabulary: `struct mount`, `struct vfsmount`, `struct mnt_namespace`, and the mount propagation lists. The mount namespace controls which mount tree a process sees; the user namespace controls credential and identifier translation. Idmapped mounts are the point where the two meet, because a mount stores a `struct mnt_idmap` derived from a user namespace descriptor.

### 18.9.4 Storage stack and concrete filesystems

The VFS presents operations, but concrete filesystems implement them. [21-filesystems.md](21-filesystems.md) covers the filesystem-specific side of the operation tables and on-disk structures. [20-block-layer.md](20-block-layer.md) continues from filesystem requests into block I/O. [22-file-io-and-io-uring.md](22-file-io-and-io-uring.md) builds on installed descriptors and file operations for asynchronous I/O. The canonical object names in this chapter are used throughout those discussions.

### 18.9.5 A note on replaced mechanisms

> **Then and now:** The original Linux 2.6 VFS already had superblocks, inodes, dentries, vfsmounts, and open files, but the way a filesystem was configured and mounted was much more monolithic. The split filesystem context API in 7.4 separates context creation, parameter parsing, superblock creation, detached mount creation, and installation into a namespace, replacing the old single-call parameter blob with explicit system calls and descriptor-backed intermediate objects. The core object names survived; the construction protocol did not.

## 18.10 Configuration summary

The following table states the configuration facts used in this chapter. All states are for the upstream `arch/x86/configs/x86_64_defconfig` on x86-64.

| Symbol | Definition or build anchor | Reference state | Meaning here |
|---|---|---|---|
| `CONFIG_FILE_LOCKING` | `fs/Kconfig:114-116`, `fs/Makefile:34` | enabled by `default y`; not explicit in defconfig | Builds `fs/locks.c` and generic lock support. |
| `CONFIG_FS_POSIX_ACL` | `fs/Kconfig:102-103`, selected by `CONFIG_EXT4_FS_POSIX_ACL=y` at defconfig line 235 | enabled by selection; not explicit as `=y` for this hidden symbol | Enables ACL fields and helpers used by ext4 in the reference build. |
| `CONFIG_USER_NS` | `init/Kconfig:1243-1256` | NOT SET | Dedicated user namespace creation is unavailable in the default build, so the idmapped-mount creation path that needs such a namespace fd is unavailable. |
| `CONFIG_NAMESPACES` | `init/Kconfig:1206-1211` | enabled by `default !EXPERT`; no explicit defconfig line | Generic namespace support is present; it does not imply user namespaces. |
| `CONFIG_XFS_FS` | no defconfig line | absent | Mentioned only as an example filesystem whose driver is not enabled in the reference build. |
| `CONFIG_BTRFS_FS` | no defconfig line | absent | Mentioned only as an example filesystem whose driver is not enabled in the reference build. |
| `CONFIG_OVERLAY_FS` | no defconfig line | absent | Mentioned only as an example filesystem whose driver is not enabled in the reference build. |

Idmapped-mount object code is compiled unconditionally through `fs/Makefile`; the runtime requirement is the availability of a suitable user namespace descriptor. There is no dedicated config symbol for the feature in 7.4.

## 18.11 Further reading

- `Documentation/filesystems/vfs.rst` — canonical overview of VFS objects and operations.
- `Documentation/filesystems/path-lookup.rst` — detailed walking rules, RCU lookup, symlinks, and mounts.
- `Documentation/filesystems/mount_api.rst` — filesystem context and new mount API contract.
- `Documentation/filesystems/idmappings.rst` — formal and kernel-oriented identifier mapping rules.
- `Documentation/filesystems/locking.rst` — locking rules for VFS data structures and filesystem methods.
