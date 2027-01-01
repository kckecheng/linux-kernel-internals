# Chapter 9: Program execution

This chapter follows one `execve()` from the syscall boundary through binary-format dispatch, ELF segment mapping, interpreter chaining, auxiliary-vector construction, credential commit, and the personality flags that shape the ABI a new program sees. This chapter implements its own material and consumes C2 via [Chapter 4, Processes and threads](04-processes-and-threads.md) and C4 via [Chapter 15, Process address space](15-process-address-space.md).

Validated against: Linux 7.4 (x86_64)

## 9.1 Turning an inert file into a live process

A file on disk is inert. It has bytes, an inode, permissions, and perhaps a setuid bit, but it has no address space, no registers, no signal disposition, and no identity. Program execution is the kernel's transaction for turning that inert object into a live image in an already-running thread, replacing nearly everything about that thread while preserving the things the rest of the system depends on: its process identifier, its thread-group membership, its file-descriptor table structure, and its relationship to a parent. The transaction is simultaneously a loader, a security checkpoint, and an identity transition. Understanding it requires holding three different problems in mind at once.

> **Concept anchor (C2):** At the operating-system level a process is a protected address space together with one or more execution contexts; threads share that address space but each has its own register set and stack, which is what makes them independently schedulable within one memory-protection domain. The kernel must therefore let exec replace almost everything about a thread — its address space, registers, credentials, and signal dispositions — while preserving the identifiers the rest of the system depends on: its process identifier, thread-group membership, and relationship to a parent. The transaction is safe precisely because the execution context is separable from the address space it currently runs in. The `struct task_struct`, thread-group model, and credential machinery that define that separation are owned by [Chapter 4, Processes and threads](04-processes-and-threads.md); this chapter follows only how exec rebuilds the context around them.

The first problem is **format dispatch**. The kernel does not know in advance whether the file handed to `execve()` is an ELF executable, a shell script beginning with `#!`, a registered `binfmt_misc` wrapper, or some other registered format. It solves this with a list of `struct linux_binfmt` handlers, each of which is offered the same `struct linux_binprm` in a fixed order and may either claim the image by returning success, decline it by returning `-ENOEXEC`, or claim it while arranging for a different file to be loaded next. The dispatch loop in `exec_binprm()` at `fs/exec.c:1792` is the mechanism that lets a script turn into an interpreter, and an interpreter turn into a dynamically linked executable, without any single format handler knowing about all the others.

The second problem is **address-space replacement**. The calling thread already has an `struct mm_struct` full of mappings: text, libraries, heap, stack, and possibly a large amount of private state. A successful exec must discard all of that and install a fresh set of mappings derived from the program headers of the new image. The kernel cannot simply unmap the old space and map the new one, because a failure halfway through would leave the thread with nothing to run and no way to return an error to user space. The solution is a build-then-switch strategy: a new `struct mm_struct` is allocated early and populated while the old one is still installed, and the switch happens at a single well-defined point inside `begin_new_exec()` at `fs/exec.c:1125`. Before that point, errors are returned to the caller; after it, errors are fatal to the task. The boundary is recorded in the `point_of_no_return` bit of `struct linux_binprm`.

> **Concept anchor (C4):** At the operating-system level, virtual memory gives each address space an authoritative description of which virtual intervals are valid and what they mean; hardware translation is only a lazily repaired projection of that description, so a valid address need not yet have a present page-table entry. The kernel must therefore build the new description before switching to it, and must never leave a thread running with a half-installed one. Exec does this by populating a fresh `struct mm_struct` with VMAs derived from the program headers while the old mapping is still installed, then switching at a single point inside `begin_new_exec()`. The interval model, VMA operations, page tables, and fault path that make the projection live are owned by [Chapter 15, Process address space](15-process-address-space.md); this chapter supplies only the arguments to those primitives.

The third problem is **identity transition**. A program image may request a change of credentials through setuid or setgid bits, may request a different ABI through personality flags, may require a secure execution mode that disables core dumps or clears compatibility flags, and may need to signal to user space that the exec was privileged so that the dynamic loader can drop privileges correctly. All of this is computed in a `struct cred` staged inside the `struct linux_binprm`, committed at the same point the address space is switched, and published to user space through the auxiliary vector on the new initial stack. The `personality()` syscall at `kernel/exec_domain.c:38` is the user-visible knob for the ABI half of this transition, but in 7.4 it is a much smaller mechanism than its name suggests.

These three problems explain why exec is one of the most carefully ordered paths in the kernel. Nearly every step has a comment explaining why it must happen before or after some other step. The ordering is not incidental; it is the contract that keeps a partial failure from becoming a security exposure or an unkillable process.

It helps to distinguish four words that are easy to blur together. A **binary format** is a class of file that a `struct linux_binfmt` handler knows how to load, such as ELF or a script. An **executable** is the file originally named by the syscall, stored in `bprm->file`. An **interpreter** is a second file that the kernel opens and loads on behalf of the first, stored in `bprm->interpreter` and then swapped into `bprm->file` by the dispatch loop. A **personality** is a set of low-byte ABI selector bits plus high-byte compatibility flags stored in `task_struct.personality`, consulted by architecture code and by the ELF loader to decide details such as whether read mappings imply execute permission or whether address zero should be mapped.

The distinction between executable and interpreter matters because the kernel preserves a reference to the original executable even after switching to the interpreter. `bprm->executable` keeps the original file alive when `AT_EXECFD` is requested, so that the interpreter can be handed a descriptor for the program it is supposed to run. The `bprm->interp` string, meanwhile, is the name reported to user space and to procfs; it changes when a format handler rewrites the interpreter path. These three notions of "the program being executed" coexist deliberately, and confusing them is a common source of misreading the code.

A fifth term is useful when discussing the loader: the **load bias**. For `ET_EXEC` images the bias is zero because every virtual address is fixed at link time. For `ET_DYN` images the bias is the difference between the linked address and the actual mapped address, and it is added to `e_entry`, `p_vaddr`, and the program-header address before they are published. `load_elf_binary()` computes it in the first `PT_LOAD` iteration. The bias is then added to `e_entry`, `phdr_addr`, `start_code`, `end_code`, `start_data`, `end_data`, and `elf_brk` at `fs/binfmt_elf.c:1245-1251`. The interpreter has its own bias, returned by `load_elf_interp()` and published as `AT_BASE`. Keeping these two biases separate is essential: the program's bias positions its own segments, while the interpreter's bias tells the dynamic linker where it was loaded.

### 9.1.1 Where this chapter fits

This chapter owns the exec path, the `binfmt` registry, interpreter handling, and personality/ABI flags. It consumes the syscall entry convention described in [Chapter 6, System calls and entry](06-system-calls-and-entry.md) and the address-space vocabulary described in [Chapter 15, Process address space](15-process-address-space.md) without redefining either. It produces the canonical names `load_elf_binary()`, `elf_format`, `struct linux_binprm`, and the ELF segment-to-VMA mapping model that other chapters refer to when they need a stable anchor.

The VFS provides the `struct file` objects that exec opens, but the internals of path lookup, dentries, and superblock operations belong to [Chapter 18, Virtual filesystem](18-virtual-filesystem.md). Credentials and LSM hooks are consulted here, but their object model and policy belong to [Chapter 27, Security and hardening](27-security-and-hardening.md). Signal dispositions are flushed here, but pending signals and delivery belong to [Chapter 7, Signals](07-signals.md). The initial process created at boot eventually calls `kernel_execve()` to become init, but the boot sequence itself belongs to [Chapter 3, Boot and initialization](03-boot-and-initialization.md). The `exec_mmap()` step installs a new address space, but the design of `vm_area_struct`, the mmap lock, and page faults belong to [Chapter 15, Process address space](15-process-address-space.md).

The diagram below fixes the high-level call path. It is expanded function by function in section 9.3.

```mermaid
flowchart TD
    A["User: execve(filename, argv, envp)"] --> B["SYSCALL_DEFINE3(execve) in fs/exec.c"]
    B --> C["scoped filename cleanup -> do_execveat_common()"]
    C --> D["alloc_bprm(): do_open_execat(); bprm_mm_init()"]
    D --> E["count() argv/envp; copy_strings() onto new stack"]
    E --> F["bprm_execve(): prepare_bprm_creds(); check_unsafe_exec()"]
    F --> G["security_bprm_creds_for_exec()"]
    G --> H["exec_binprm(): interpreter loop"]
    H --> I["search_binary_handler(): prepare_binprm(); security_bprm_check()"]
    I --> J{"format handler returns"}
    J -->|"ENOEXEC"| K["try next linux_binfmt"]
    K --> I
    J -->|"success, no interpreter"| L["begin_new_exec(): point of no return"]
    J -->|"success, interpreter set"| M["swap interpreter into bprm->file; loop"]
    M --> I
    L --> N["de_thread(); exec_mmap(); commit_creds()"]
    N --> O["load_elf_binary(): SET_PERSONALITY2(); setup_arg_pages()"]
    O --> P["elf_load() each PT_LOAD; load_elf_interp() if needed"]
    P --> Q["create_elf_tables(): auxv, argv, envp on stack"]
    Q --> R["set_binfmt(); finalize_exec(); START_THREAD()"]
    R --> S["User: entry point in new program"]
```

### 9.1.2 Why the ordering is a security property

The unusual ordering in the exec path is not cosmetic. Almost every dangerous failure mode in operating-system design has a corresponding ordering rule in this code, and reading the comments as a set reveals the threat model.

Consider the problem of a partially replaced address space. If the kernel unmapped the old `struct mm_struct` before the new one was fully populated, a page fault on a signal or a tracing attachment during the window would find a task with no valid mapping for its instruction pointer. The build-then-switch strategy avoids this: `bprm->mm` is allocated and populated while `current->mm` still describes the old program, and `exec_mmap()` performs the swap under `exec_update_lock` with interrupts disabled around the pointer update. A failure before `exec_mmap()` simply frees the new space and returns an error; a failure after it means the task has already committed.

Consider the problem of credentials. A setuid binary must not run with the old credentials even for a single instruction. Conversely, the old credentials must remain in force until all checks that depend on them have completed, because the decision to grant the new identity depends on the current identity through the `no_new_privs` check and through user-namespace mappings. The staged `struct cred` in `bprm->cred` resolves this: `bprm_fill_uid()` computes the target identity without changing `current`, and `commit_creds()` installs it at the same point the address space switches. The `cred_guard_mutex` prevents a debugger from changing the task's credentials between computation and commit.

Consider the problem of file descriptors. If `close_on_exec` were processed after the task became dumpable in its new form, a privileged program could race with another thread in the same thread group and read a descriptor that should have been closed. The comment at `fs/exec.c:1186` explains that close-on-exec descriptors must be closed before dumpability changes. `close_cloexec_files()` at `fs/exec.c:1196` performs that work before `task_exec_state_set_dumpable()` is called in `begin_new_exec()`. The `de_thread()` call earlier is what makes this safe, because after it there is no other thread that could observe the intermediate state.

Consider the problem of interpreters. A script whose path is `/dev/fd/3/name` against a descriptor marked `O_CLOEXEC` will become unreadable the moment descriptors are closed. The script loader detects `BINPRM_FLAGS_PATH_INACCESSIBLE` and refuses the exec at `fs/binfmt_script.c:93` rather than letting the interpreter start and fail later with a confusing error. Similarly, when `have_execfd` is set and the interpreter itself is not a mappable ELF image, the dispatch loop refuses to continue with `-ENOEXEC` at `fs/exec.c:1820` because the original executable could not be delivered any other way.

Finally, consider the problem of error reporting after commitment. Once the old mm is released and credentials are committed, there is no "old program" to return to. The `point_of_no_return` flag marks that boundary, and the `out:` label in `bprm_execve()` at `fs/exec.c:1841` converts any later failure into a fatal `SIGSEGV`. This is why the architecture hook `arch_check_elf()` at `fs/binfmt_elf.c:1003` in `load_elf_binary()` is called before `begin_new_exec()` at `fs/binfmt_elf.c:1007`: it is the last point at which architecture code could reject the image with a normal error code, although on x86_64 the generic inline implementation always proceeds.

These rules are consistent with the general kernel pattern of computing a complete replacement object and publishing it with one atomic pointer update. Exec is simply the largest and most security-sensitive instance of that pattern in the tree.

## 9.2 Key data structures

### 9.2.1 `struct linux_binprm`

`struct linux_binprm` at `include/linux/binfmts.h:28` is the central object of the whole path. It is allocated by `alloc_bprm()` at `fs/exec.c:1508` and freed by `free_bprm()` at `fs/exec.c:1414`. Its fields fall into several groups.

The **file group** contains `struct file *file`, the currently examined executable; `struct file *executable`, the original file preserved for `AT_EXECFD`; `struct file *interpreter`, the file a handler has decided to load next; and `struct filename`-derived strings `filename`, `interp`, and `fdpath`. `bprm->filename` is the name seen by procps, `bprm->interp` is the name of the binary really executed, and `bprm->fdpath` is a generated `/dev/fd/<n>` name for `execveat()` on a descriptor. `alloc_bprm()` sets `bprm->interp = bprm->filename` initially; a handler that changes the interpreter calls `bprm_change_interp()` at `fs/exec.c:1582` to reallocate the string.

The **address-space group** contains `struct mm_struct *mm`, the freshly allocated address space that will become `current->mm`; `struct vm_area_struct *vma`, the temporary initial stack VMA created by `create_init_stack_vma()` inside `bprm_mm_init()` at `fs/exec.c:258`; `unsigned long vma_pages`; `unsigned long p`, the current top of the argument stack as strings are copied; and `struct rlimit rlim_stack`, a snapshot of the stack limit taken before any credentials change. Keeping the snapshot matters because a setuid transition can reset the effective stack limit, and all argument-size arithmetic must use one consistent value.

The **argument group** contains `int argc`, `int envc`, and `char buf[BINPRM_BUF_SIZE]`. The buffer holds the first bytes of the file, read by `prepare_binprm()` at `fs/exec.c:1711` with `kernel_read()`. Every format handler examines this same buffer; the ELF loader checks `e_ident` against `ELFMAG`, and the script loader checks for `#!`. The size `BINPRM_BUF_SIZE` is deliberately large enough for an ELF header plus program headers in the common case, but the loader reloads program headers explicitly with `load_elf_phdrs()` when they are needed.

The **credential group** contains `struct cred *cred`, the staged credentials; `int unsafe`, a bitmask of `LSM_UNSAFE_*` conditions; `unsigned int per_clear`, the personality bits to clear on a privileged exec; and `int secureexec`. The `per_clear` mask is set by `bprm_fill_uid()` at `fs/exec.c:1641` when a setuid or setgid bit is honored. `PER_CLEAR_ON_SETID` is defined at `include/uapi/linux/personality.h:31`. Later, the mask is applied with `me->personality &= ~bprm->per_clear` at `fs/exec.c:1236`. This is how a program that gains privileges loses compatibility flags such as `READ_IMPLIES_EXEC` and `ADDR_NO_RANDOMIZE` that could undermine those privileges.

The **flag group** is a set of bitfields. `have_execfd` records that the original executable must be passed to the interpreter as a descriptor. `execfd_creds` asks the interpreter to use the script's credentials. `secureexec` marks a privilege-gaining exec so that `AT_SECURE` is set in the auxiliary vector. `point_of_no_return` becomes true inside `begin_new_exec()` at `fs/exec.c:1120`; after that, failures cannot be reported to user space and `bprm_execve()` forces a fatal signal instead. `comm_from_dentry` says the task name should come from the dentry rather than the path string. `is_check` marks an `AT_EXECVE_CHECK` operation that must stop before mutating the task. The `interp_flags` field carries `BINPRM_FLAGS_*` values defined in `include/linux/binfmts.h:74`, including `BINPRM_FLAGS_PATH_INACCESSIBLE`, which makes the script loader refuse an exec whose path will vanish when `O_CLOEXEC` descriptors are closed.

Finally, `unsigned long exec` records the address of the filename string as it will appear on the new stack, and `int execfd` holds the descriptor installed for the interpreter. These feed `AT_EXECFN` and `AT_EXECFD` in the auxiliary vector.

### 9.2.2 `struct linux_binfmt` and the format registry

`struct linux_binfmt` at `include/linux/binfmts.h:126` is small by design:

- `struct list_head lh` links it into the global `formats` list declared at `fs/exec.c:90`.
- `struct module *module` holds a module reference while a handler runs.
- `int (*load_binary)(struct linux_binprm *)` is the dispatch entry point.
- Under `CONFIG_COREDUMP`, `int (*core_dump)(struct coredump_params *)` and `unsigned long min_coredump` describe how to produce a core file for this format.

Registration is intentionally simple. `register_binfmt()` at `include/linux/binfmts.h:150` is an inline wrapper that calls `__register_binfmt(fmt, 0)`; `insert_binfmt()` at `include/linux/binfmts.h:155` calls `__register_binfmt(fmt, 1)`. The real work is in `__register_binfmt()` at `fs/exec.c:93`, which takes `binfmt_lock` and either appends to or prepends the `formats` list. `unregister_binfmt()` at `fs/exec.c:101` removes an entry under the same lock. The `insert_binfmt()` variant exists so that `binfmt_misc` can put its catch-all handler at the head of the list; `init_misc_binfmt()` at `fs/binfmt_misc.c:1681` uses it, while the ELF and script initializers use `register_binfmt()`.

The ordering is observable. The `elf_format`, `script_format`, and `misc_format` handlers are registered with `core_initcall`; their definitions are at `fs/binfmt_elf.c:96` and `fs/binfmt_script.c:140`. The `insert_binfmt()` call puts misc first, so user-configured wrappers get the first chance to claim a file. Within `search_binary_handler()`, handlers are walked with `list_for_each_entry()` under a read lock, and each handler's module is pinned with `try_module_get()` before the lock is dropped for the call. This allows a handler to be unregistered concurrently without its code disappearing mid-execution.

`set_binfmt()` at `fs/exec.c:2012` records the winning handler in `current->mm->binfmt`, taking a module reference so the format stays loaded as long as the address space exists. A successful ELF load calls it at `fs/binfmt_elf.c:1288`; a script load does not, because the script handler is only a rewrite step and the eventual ELF interpreter will set the format.

### 9.2.3 `struct binfmt_misc`

`struct binfmt_misc` at `include/linux/binfmts.h:100` holds the user-configurable registry created through the `binfmt_misc` filesystem. It contains `struct list_head entries`, an `rwlock_t entries_lock`, and a `bool enabled`. The `load_misc_binary()` handler at `fs/binfmt_misc.c:146` consults this registry, reading the first bytes of the file and matching them against registered magic, extension, or name rules. Because `CONFIG_BINFMT_MISC` is explicitly `=y` at `arch/x86/configs/x86_64_defconfig:61`, the reference build always has this handler available; it is still empty until user space mounts the filesystem and writes entries.

### 9.2.4 ELF header structures

The ELF loader works with two canonical structures from `include/uapi/linux/elf.h`. `struct elf64_hdr` at `include/uapi/linux/elf.h:234` is the 64-bit ELF header. Its fields used by the loader are `e_ident` (the magic and class bytes), `e_type` (`ET_EXEC` or `ET_DYN`), `e_machine` (checked by `elf_check_arch()`), `e_entry` (the relative entry address), `e_phoff` (the program-header table file offset), `e_flags`, and `e_phnum` (the number of program headers). Inside the kernel, `include/linux/elf.h:53` defines `elfhdr` as an alias for `elf64_hdr` on 64-bit builds, which is why the ELF loader declares `struct elfhdr *elf_ex = (struct elfhdr *)bprm->buf`.

`struct elf64_phdr` at `include/uapi/linux/elf.h:268` is the 64-bit program header. Its fields are `p_type`, `p_flags`, `p_offset`, `p_vaddr`, `p_paddr`, `p_filesz`, `p_memsz`, and `p_align`. The loader cares about `PT_LOAD` segments, which become VMAs; `PT_INTERP`, which names the interpreter; `PT_GNU_STACK`, which controls executable-stack policy; `PT_GNU_PROPERTY`, which carries GNU property notes; and `PT_LOPROC` through `PT_HIPROC`, which are passed to `arch_elf_pt_proc()` at `fs/binfmt_elf.c:571`. The permission bits `PF_R`, `PF_W`, and `PF_X` are translated into `PROT_READ`, `PROT_WRITE`, and `PROT_EXEC` by `make_prot()` at `fs/binfmt_elf.c:622`.

`load_elf_phdrs()` at `fs/binfmt_elf.c:517` reads the program-header table into kernel memory, performing the size and count checks needed to reject a malformed image before any mapping occurs. `struct gnu_property` at `include/linux/elf.h:81` represents `NT_GNU_PROPERTY_TYPE_0` notes, parsed by `parse_elf_property()` at `fs/binfmt_elf.c:725` and `parse_elf_properties()` at `fs/binfmt_elf.c:772`.

### 9.2.5 `struct arch_elf_state` and architecture hooks

`struct arch_elf_state` is forward-declared at `include/linux/elf.h:86` and defined by architecture code. It carries the results of parsing architecture-specific ELF notes so that later steps can adjust protection and mapping decisions. `arch_elf_pt_proc()` at `fs/binfmt_elf.c:588` and `arch_check_elf()` at `fs/binfmt_elf.c:612` are generic inline hooks used when `CONFIG_ARCH_BINFMT_ELF_STATE` is unset; both simply return zero, so x86_64 has no override of `arch_check_elf()` in 7.4 and its call at `fs/binfmt_elf.c:1003` is a hook point rather than an active rejection on that architecture. `arch_parse_elf_property()` at `include/linux/elf.h:89` and `arch_elf_adjust_prot()` at `include/linux/elf.h:104` provide the property-parsing and protection hooks. `SET_PERSONALITY2()` at `include/linux/elf.h:21` defaults to `SET_PERSONALITY(ex)`, which x86 defines as `set_personality_64bit()` at `arch/x86/include/asm/elf.h:258`.

The x86 implementation of `set_personality_64bit()` at `arch/x86/kernel/process_64.c:716` is worth reading closely. It does not overwrite the personality inherited from the parent; it clears the 32-bit address flag, records that the syscall should be reported as `execve` for tracing, clears the compatibility status bit, and marks the address space as having a vsyscall page. The result is that a native 64-bit ELF exec preserves high-byte personality flags from the parent unless they were cleared by `per_clear`, while the ABI selector is reset to the native value.

### 9.2.6 Personality flags

`include/uapi/linux/personality.h` is the authoritative list. The low byte selects a personality type: `PER_LINUX` is zero, `PER_LINUX32` is eight, and a handful of historical values occupy the remaining slots. The high three bytes are compatibility flags. The ones the ELF loader and exec path inspect directly are:

- `ADDR_NO_RANDOMIZE` at `include/uapi/linux/personality.h:13`, which suppresses address-space randomization by causing the ELF loader to skip setting `PF_RANDOMIZE`.
- `MMAP_PAGE_ZERO` at `include/uapi/linux/personality.h:17`, which makes the loader map a read-only page at address zero and then seal it. The mapping is made at `fs/binfmt_elf.c:1354` and sealed by `mseal_mmap_page_zero()` at `fs/binfmt_elf.c:1357`.
- `READ_IMPLIES_EXEC` at `include/uapi/linux/personality.h:19`, which the loader may set automatically when the architecture's executable-implies-read check returns true.
- `ADDR_COMPAT_LAYOUT`, `ADDR_LIMIT_32BIT`, and the remaining historical flags, which are consumed by architecture and memory-management code outside this chapter.

The distinction between a personality type and a personality flag is important even though both live in the same integer. The type occupies the low byte and is meant to be a single selector; the flags occupy the upper bytes and are meant to be combined. The `personality()` accessor at `include/linux/personality.h:10` masks with `PER_MASK` precisely because callers such as tracing code want the selector without the flags. Conversely, the loader tests individual flag bits with `&` and never interprets the low byte as a number to be looked up. This is why the removal of the old lookup table did not require changing the syscall interface: user space was always passing a bitmask, and the kernel was always free to interpret it however it liked.

`PER_CLEAR_ON_SETID` at `include/uapi/linux/personality.h:31` combines the four security-relevant flags that must be cleared when a setuid or setgid exec grants privileges: `READ_IMPLIES_EXEC`, `ADDR_NO_RANDOMIZE`, `ADDR_COMPAT_LAYOUT`, and `MMAP_PAGE_ZERO`. The macro `set_personality()` at `include/linux/personality.h:15` is a direct assignment to `current->personality`; the `personality()` accessor at `include/linux/personality.h:10` masks with `PER_MASK` to return only the low-byte selector.

`task_struct.personality` is declared at `include/linux/sched.h:997` as `unsigned int`. It is inherited across `fork()` as part of the task structure and modified only by `personality()`, by the ELF loader, or by the `per_clear` operation during a privileged exec. There is no separate object representing an ABI domain in 7.4; the flags are bits in the task.

### 9.2.7 Credentials, dumpability, and the staged identity

The `struct cred *cred` field of `struct linux_binprm` deserves a closer look because it is the object that makes privilege changes atomic. `prepare_bprm_creds()` at `fs/exec.c:1417` calls `prepare_exec_creds()`, which returns a copy of the current credentials. All subsequent modification happens on that copy. `bprm_fill_uid()` at `fs/exec.c:1641` reads the inode mode under `inode_lock()`, reloads it to close a race with a concurrent chmod, and checks `mnt_may_suid()` and `task_no_new_privs()` before honoring `S_ISUID` or `S_ISGID`. If either bit is honored, it ORs `PER_CLEAR_ON_SETID` into `bprm->per_clear` and writes the mapped `vfsuid` or `vfsgid` into `bprm->cred->euid` or `bprm->cred->egid`.

The check for `S_ISGID` requires both `S_ISGID` and `S_IXGRP`, a detail that prevents a setgid bit on a non-group-executable file from granting a group identity. The check for user and group namespace mappings rejects a setuid value that cannot be represented in the current user namespace, rather than silently mapping it to overflowuid. These are the kinds of decisions that must be made before commit and cannot be revisited afterward.

Dumpability is a related but separate concept. `would_dump()` at `fs/exec.c:1354` checks `inode_permission()` with `MAY_READ` on the executable and sets `BINPRM_FLAGS_ENFORCE_NONDUMP` if the file cannot be read by its owner. In `begin_new_exec()`, that flag or a uid/gid mismatch causes `task_exec_state_set_dumpable(suid_dumpable)` instead of `TASK_DUMPABLE_OWNER`. The `suid_dumpable` sysctl, whose handler is `proc_dointvec_minmax_coredump()` at `fs/exec.c:2081`, controls the resulting value. A privileged process that executed an unreadable binary therefore cannot be core-dumped by its parent, which is the property the check is designed to preserve.

The security hooks bracket these decisions. `security_bprm_creds_for_exec()` runs before dispatch and can set `bprm->secureexec` or reject the exec. `security_bprm_check()` runs inside `search_binary_handler()` after the buffer is filled, so LSMs can inspect the file content. `security_bprm_creds_from_file()` runs inside `bprm_creds_from_file()` after the format handler has identified the real executable, which matters when an interpreter has replaced the original file. `security_bprm_committing_creds()` and `security_bprm_committed_creds()` bracket the `commit_creds()` call. The semantics of each hook belong to [Chapter 27, Security and hardening](27-security-and-hardening.md); what matters here is that all five are invocation points on one ordered path.

### 9.2.8 The formats list and module lifetime

The global `formats` list at `fs/exec.c:90` is protected by `static DEFINE_RWLOCK(binfmt_lock)` at `fs/exec.c:91`. Readers hold it while walking the list and release it around the `load_binary()` call; writers hold it for the `list_add()` or `list_del()`. This is a classic reader-writer pattern adapted to a callback that may sleep: the lock is never held across the callback itself.

Module lifetime is handled by `try_module_get(fmt->module)` at `fs/exec.c:1666`. If the handler's module is being unloaded, `try_module_get()` fails and the entry is skipped without ever calling into code that might be unmapped. After the callback returns, `put_binfmt()` at `fs/exec.c:110` releases the reference. A second reference is held by `mm->binfmt` through `set_binfmt()`, so a format that produced a live address space cannot be unloaded while that address space exists. This is why `set_binfmt()` is called by `load_elf_binary()` but not by `load_script()`: the script handler only rewrote the bprm, and the eventual ELF handler will take the persistent reference.

The registry is intentionally tiny. There is no priority number, no name lookup, and no capability negotiation. Order is determined entirely by `register_binfmt()` versus `insert_binfmt()`, and the only dynamic configuration is the `binfmt_misc` entry list. A consequence is that adding a new format requires registering another `struct linux_binfmt` at init time; a handler cannot be installed from user space except through the `binfmt_misc` rules.

### 9.2.9 x86-64 ELF base addresses and randomization

On x86-64, `ELF_ET_DYN_BASE` at `arch/x86/include/asm/elf.h:235` selects the base for position-independent executables. The macro distinguishes a 32-bit compatibility address space from the native 64-bit one through `mmap_is_ia32()`; this chapter concerns only the native branch, where the base is placed well above the mmap region so that the heap has room to grow. A static position-independent loader, which has no `PT_INTERP`, is deliberately loaded at the architecture's normal mmap base instead. The comment block at `fs/binfmt_elf.c:1109` explains the reason: invoking a loader directly with a program as its argument must not let the loader's mapping collide with the program's mapping, and both must leave room for `brk`.

`arch_mmap_rnd()` at `arch/x86/include/asm/elf.h` supplies the randomization offset added to the base when `PF_RANDOMIZE` is set. `maximum_alignment()` at `fs/binfmt_elf.c:491` reads `p_align` from the program headers and lets a large requested alignment override the default, using a temporary probe mapping for loaders with no interpreter. `arch_randomize_brk()` adds a separate randomization to the heap when `randomize_va_space` is greater than one. These three knobs together define the address layout that user space observes; none of them changes the fundamental segment-to-VMA translation described in section 9.3.6.

The `MMAP_PAGE_ZERO` compatibility path at `fs/binfmt_elf.c:1354` uses `vm_mmap()` with `MAP_FIXED` at address zero and then seals the mapping with `mseal_mmap_page_zero()` at `fs/binfmt_elf.c:1357`. Sealing prevents later user-space changes to the mapping. The call is wrapped in a warning because a failure to seal is not treated as fatal to the exec; the mapping itself is the compatibility behavior that matters.

### 9.2.10 The auxiliary vector and initial stack

The new program's initial stack is built in two phases. First, `copy_strings()` at `fs/exec.c:448` copies the filename, environment strings, and argument strings into the fresh address space, updating `bprm->p` as it goes. Second, `setup_arg_pages()` at `fs/exec.c:603` moves the temporary argument area to its final location near `STACK_TOP` and fixes its permissions according to the `PT_GNU_STACK` decision. Finally, `create_elf_tables()` at `fs/binfmt_elf.c:165` writes the `argc` word, the `argv` pointer array, the `envp` pointer array, and the auxiliary vector, then copies the vector from `mm->saved_auxv` to user space.

`create_elf_tables()` emits entries with the `NEW_AUX_ENT()` macro defined at `fs/binfmt_elf.c:233`. The entries include `AT_HWCAP`, `AT_PAGESZ`, `AT_CLKTCK`, `AT_PHDR`, `AT_PHENT`, `AT_PHNUM`, `AT_BASE`, `AT_FLAGS`, `AT_ENTRY`, `AT_UID`, `AT_EUID`, `AT_GID`, `AT_EGID`, `AT_SECURE`, `AT_RANDOM`, `AT_EXECFN`, and conditionally `AT_PLATFORM`, `AT_BASE_PLATFORM`, `AT_EXECFD`, and the rseq entries. `AT_SECURE` is set from `bprm->secureexec`, which is how a privileged exec tells glibc to enter secure mode. `AT_BASE` receives `interp_load_addr`, the relocation base of the interpreter, so the dynamic linker can find itself. `AT_PHDR` and `AT_PHNUM` let user space locate its own program headers without parsing the file again. The x86-specific layout is documented in `Documentation/arch/x86/elf_auxvec.rst`.

## 9.3 Control flow through named functions

### 9.3.1 Syscall entry and common setup

The native entry points are `SYSCALL_DEFINE3(execve, ...)` at `fs/exec.c:2030` and `SYSCALL_DEFINE5(execveat, ...)` at `fs/exec.c:2040`. The x86-64 syscall table at `arch/x86/entry/syscalls/syscall_64.tbl:71` maps number 59 to `execve`, number 322 to `execveat`, and number 135 to `personality`. The syscall-entry machinery itself is owned by [Chapter 6, System calls and entry](06-system-calls-and-entry.md); this chapter starts at the C function.

`execve()` declares `CLASS(filename, name)(filename)` at `fs/exec.c:2035`. `CLASS()` is a scoped-cleanup declaration defined at `include/linux/cleanup.h:299`: backed by `DEFINE_CLASS(filename, ...)` at `include/linux/fs.h:2598`, it acquires the user path with `getname()` and arranges for `putname()` when the scope exits. It then calls `do_execveat_common()` at `fs/exec.c:1895` with `AT_FDCWD` and zero flags. `execveat()` follows the same pattern. Its `SYSCALL_DEFINE5(execveat, ...)` entry at `fs/exec.c:2040` declares a scoped `filename_uflags` cleanup variable at `fs/exec.c:2046` for the filename and flags. That class extension calls `getname_uflags()` at `include/linux/fs.h:2601`, making the flags available both to path lookup and to the security checks. `do_execveat_common()` first rechecks `RLIMIT_NPROC` for tasks that previously exceeded it, then calls `alloc_bprm()`.

`alloc_bprm()` opens the executable with `do_open_execat()` at `fs/exec.c:769`, which builds `struct open_flags` with `__FMODE_EXEC` and `MAY_EXEC`, follows symlinks unless `AT_SYMLINK_NOFOLLOW` is given, rejects `noexec` mounts through `path_noexec()`, asserts that the resulting inode is regular, and calls `exe_file_deny_write_access()` to prevent writes while the file is being mapped. It then allocates the `struct linux_binprm`, chooses the reported filename, allocates a new `struct mm_struct` through `bprm_mm_init()`, and takes the stack-limit snapshot.

`do_execveat_common()` then counts the argument and environment strings with `count()` at `fs/exec.c:329`, applies `bprm_stack_limits()` at `fs/exec.c:403`, and copies the strings with `copy_string_kernel()` and `copy_strings()`. An empty `argv` is repaired by inserting an empty string, with a warning, so that user programs walking from `argv[1]` do not wander into `envp`. Only then does it call `bprm_execve()`.

### 9.3.2 Credentials and the unsafe check

`bprm_execve()` at `fs/exec.c:1841` prepares the staged credentials with `prepare_bprm_creds()`, which takes `cred_guard_mutex` and allocates `bprm->cred`. Holding this mutex prevents a concurrent `ptrace_attach()` from changing the task's credentials while they are being computed. `check_unsafe_exec()` at `fs/exec.c:1599` then records `LSM_UNSAFE_PTRACE`, `LSM_UNSAFE_NO_NEW_PRIVS`, or `LSM_UNSAFE_SUBPROCESS` conditions depending on the task's ptrace state and the number of processes sharing its filesystem context.

`security_bprm_creds_for_exec()` gives LSMs the first chance to reject the exec or to set `bprm->secureexec`. If `bprm->is_check` is set, meaning this was an `AT_EXECVE_CHECK` operation, the path stops here and returns success without changing the calling thread; this is the behavior documented in `Documentation/userspace-api/check_exec.rst`. Otherwise `exec_binprm()` is called.

### 9.3.3 Format dispatch

`exec_binprm()` at `fs/exec.c:1792` is the interpreter loop. It saves the old pid and virtual pid for tracing, then iterates up to six times. The loop body calls `search_binary_handler()`; on success, if `bprm->interpreter` is non-null, it moves that file into `bprm->file`, clears the pointer, releases the old executable (or preserves it in `bprm->executable` when `have_execfd` is set), and starts again. The comment at `fs/exec.c:1803` describes this as five levels of binfmt rewrites before failing hard; the guard at `fs/exec.c:1806` rejects depth greater than five with `-ELOOP`. This is what stops a chain of scripts that endlessly invoke one another.

`search_binary_handler()` at `fs/exec.c:1758` calls `prepare_binprm()` to read the first `BINPRM_BUF_SIZE` bytes, calls `security_bprm_check()`, and walks the `formats` list. For each handler it takes a module reference, drops the list lock, calls `load_binary()`, reacquires the lock, and releases the module reference. It stops as soon as a handler returns anything other than `-ENOEXEC`, or when `bprm->point_of_no_return` becomes true. If no handler claims the file, it returns `-ENOEXEC`.

The `-ENOEXEC` convention is the contract between handlers. A handler that recognizes the file but finds it malformed should return a different error, because returning `-ENOEXEC` would let the next handler try and potentially mask the real problem. `load_elf_binary()` follows this rule: it begins with `retval = -ENOEXEC` and only changes the value after the magic check succeeds.

### 9.3.4 The point of no return

`begin_new_exec()` at `fs/exec.c:1125` is called by successful format handlers, not by the common path. It first computes final credentials through `bprm_creds_from_file()`, which calls `bprm_fill_uid()` to honor setuid and setgid bits and `security_bprm_creds_from_file()` to let LSMs adjust the credentials. It then fires `trace_sched_prepare_exec()`, sets `point_of_no_return`, and performs the irreversible sequence:

1. `de_thread()` at `fs/exec.c:923` kills the other threads in the thread group, so the execing thread becomes the only member.
2. `unshare_fd(CLONE_FILES, &files)` gives the task a private copy of the file-descriptor table if it was shared, installed with `switch_files_struct()`.
3. `set_mm_exe_file()` records the executable in the new address space before `bprm->mm` is cleared.
4. `would_dump()` marks the task non-dumpable if the executable is not readable.
5. `exec_mmap()` at `fs/exec.c:845` installs the new address space, releasing the old one.
6. `exec_task_namespaces()`, POSIX timer teardown, `unshare_sighand()`, `flush_thread()`, and `clear_syscall_work_syscall_user_dispatch()` reset per-task state.
7. `me->personality &= ~bprm->per_clear` clears privileged-exec compatibility flags.
8. `close_cloexec_files()` closes descriptors marked `O_CLOEXEC` before dumpability changes, avoiding a race with user space.
9. `__set_task_comm()` installs the task name, `flush_signal_handlers()` resets signal dispositions, and `self_exec_id` is incremented.
10. `commit_creds()` installs the staged credentials, bracketed by `security_bprm_committing_creds()` and `security_bprm_committed_creds()`.
11. If `have_execfd` is set, `get_unused_fd_flags()` and `fd_install()` hand the original executable to the interpreter.

`setup_new_exec()` at `fs/exec.c:1376` is called later by the ELF loader to pick the mmap layout and release the locks taken during credential preparation. `finalize_exec()` at `fs/exec.c:1402` stores any stack-limit change immediately before `START_THREAD()` takes over. The three functions are deliberately separate because different format handlers need to call them at different points in their own setup.

### 9.3.5 ELF recognition

`load_elf_binary()` at `fs/binfmt_elf.c:829` starts with the consistency checks. It compares `e_ident` against `ELFMAG`, requires `e_type` to be `ET_EXEC` or `ET_DYN`, calls `elf_check_arch()`, rejects FDPIC images, and verifies that the file can be mapped. It then calls `load_elf_phdrs()` to read the program headers.

The reason the header is read twice is worth stating. `bprm->buf` is a fixed-size array, and an ELF file may have more program headers than fit in it. `load_elf_phdrs()` allocates a correctly sized kernel array and reads the entire table from the file at its `e_phoff` offset, validating the count and the multiplication before allocating. The loader then discards the buffer copy and works from the full array. `prepare_binprm()` still fills the buffer because every format handler needs the first bytes for recognition, and because the ELF magic check must happen before any allocation based on attacker-controlled header fields.

The first program-header loop looks for `PT_GNU_PROPERTY` and `PT_INTERP`. When it finds `PT_INTERP`, it allocates a buffer, reads the interpreter path with `elf_read()`, requires it to be NUL-terminated and no longer than `PATH_MAX`, and opens it with `open_exec()`. It then reads the interpreter's ELF header. A second loop inspects `PT_GNU_STACK` to decide `EXSTACK_ENABLE_X` or `EXSTACK_DISABLE_X`, and passes `PT_LOPROC` through `PT_HIPROC` to `arch_elf_pt_proc()`.

If an interpreter exists, the loader verifies that it is an ELF image for the same architecture, reads its program headers, and passes its architecture-specific headers to `arch_elf_pt_proc()` with `is_interp` true. `parse_elf_properties()` processes GNU property notes, and `arch_check_elf()` at `fs/binfmt_elf.c:1003` gives architecture code its last chance to reject the image before any state is changed.

Only after all checks pass does the loader call `begin_new_exec()` at `fs/binfmt_elf.c:1007`. Immediately afterward it calls `SET_PERSONALITY2()` at `fs/binfmt_elf.c:1016`, then possibly sets `READ_IMPLIES_EXEC`, then decides whether to set `PF_RANDOMIZE` based on `ADDR_NO_RANDOMIZE` and the `randomize_va_space` sysctl. `setup_new_exec()` follows. The ordering is explicit in the comment at `fs/binfmt_elf.c:1014`: `STACK_TOP` used by `setup_arg_pages()` may depend on the personality, so personality must be set first.

### 9.3.6 ELF segment-to-VMA mapping

The main mapping loop at `fs/binfmt_elf.c:1042` processes each `PT_LOAD` segment. For each one it computes protection with `make_prot()` and sets `elf_flags = MAP_PRIVATE`. The first load segment is special:

- For `ET_EXEC`, it uses `MAP_FIXED_NOREPLACE` so the kernel maps at the exact link-time address but reports a collision rather than silently overwriting an existing mapping.
- For `ET_DYN` with an interpreter, meaning a position-independent executable, it sets `load_bias = ELF_ET_DYN_BASE`, adds `arch_mmap_rnd()` randomization when `PF_RANDOMIZE` is set, applies requested alignment, and uses `MAP_FIXED_NOREPLACE`.
- For `ET_DYN` without an interpreter, meaning a static position-independent loader, it relies on the architecture's mmap base and a zero bias, unless a large alignment is requested, in which case a temporary probe mapping discovers the base.

Subsequent load segments use `MAP_FIXED` because the first mapping has already reserved the whole region. `total_mapping_size()` at `fs/binfmt_elf.c:460` computes the span from the lowest to the highest `PT_LOAD` address, used to reserve the whole image at once and avoid overlapping the interpreter.

`elf_map()` at `fs/binfmt_elf.c:368` rounds the segment to page boundaries, computes a file offset aligned with `p_vaddr`, and calls `vm_mmap()`. When `total_size` is nonzero, it first maps the full span and then unmaps the tail, a technique that prevents randomization from placing the interpreter over the program. `elf_load()` at `fs/binfmt_elf.c:412` wraps `elf_map()` and handles the `p_memsz > p_filesz` case: it zeroes the tail of the last file-backed page with `padzero()` at `fs/binfmt_elf.c:127`, then maps the remaining anonymous pages with `vm_brk_flags()`. The result is that a segment's file bytes, zero-filled tail, and anonymous BSS pages end up as one or more VMAs with the correct permissions.

The diagram below shows this translation for a typical three-segment ELF image.

```mermaid
flowchart LR
    subgraph FILE["ELF file on disk"]
        H["ELF header + program headers"]
        T["PT_LOAD text: r-x, p_offset/p_vaddr/p_filesz"]
        D["PT_LOAD data: rw-, p_offset/p_vaddr/p_filesz + p_memsz"]
        I["PT_INTERP: /lib64/ld-linux-x86-64.so.2"]
    end
    subgraph PROC["New address space VMAs"]
        HV["no VMA; headers copied to auxv via AT_PHDR"]
        TV["VMA r-x from vm_mmap(file, offset, size)"]
        DV1["VMA rw- file-backed data page"]
        DV2["VMA rw- anonymous BSS via vm_brk_flags()"]
        IV["interpreter PT_LOAD VMAs via load_elf_interp()"]
        SV["VMA rw- initial stack via setup_arg_pages()"]
    end
    H -->|"phdr_addr, AT_PHDR/AT_PHNUM"| HV
    T -->|"elf_load() -> elf_map()"| TV
    D -->|"elf_map()"| DV1
    D -->|"padzero() + vm_brk_flags()"| DV2
    I -->|"open_exec() -> load_elf_interp()"| IV
    H -->|"create_elf_tables()"| SV
```

After the mapping loop, `load_elf_binary()` computes the final entry point. If there is an interpreter, `load_elf_interp()` at `fs/binfmt_elf.c:642` maps its `PT_LOAD` segments with the same helpers, returning the relocation base; the final entry is `interp_load_addr + interp_elf_ex->e_entry`. If there is no interpreter, the entry is `e_entry + load_bias`. The loader also records `start_code`, `end_code`, `start_data`, `end_data`, and `elf_brk` in `struct mm_struct`, and sets `start_brk` and `brk` from `elf_brk`, with extra randomization under `randomize_va_space > 1`.

One historical compatibility detail remains visible here: if `MMAP_PAGE_ZERO` is set, the loader maps page zero read-only and seals it at `fs/binfmt_elf.c:1357`. This exists solely for old binaries that expected the SVr4 behavior and is cleared on privileged exec via `PER_CLEAR_ON_SETID`.

### 9.3.7 Building the initial stack

`setup_arg_pages()` at `fs/exec.c:603` runs before the segment mapping loop. It aligns the stack top, checks `mmap_min_addr`, computes a stack shift, and moves the temporary argument VMA from its initial position at `STACK_TOP_MAX` down to the final position. It applies `VM_STACK_FLAGS`, adds or removes `VM_EXEC` according to the `PT_GNU_STACK` decision, and warns once if the stack ends up executable. It then calls `expand_stack_locked()` to reserve the initial stack growth region.

`create_elf_tables()` at `fs/binfmt_elf.c:165` runs after the segment mapping and interpreter loading. It aligns the stack pointer with `arch_align_stack()`, copies platform strings and sixteen random bytes to the stack, and fills `mm->saved_auxv` with the auxiliary vector entries listed in section 9.2.7. It then computes the final stack layout, grows the stack VMA with `find_extend_vma_locked()`, and writes `argc`, the `argv` pointers, the `envp` pointers, and the auxiliary vector to user space. `mm->arg_start`, `mm->arg_end`, `mm->env_start`, and `mm->env_end` are set along the way.

The last steps are `set_binfmt(&elf_format)` at `fs/binfmt_elf.c:1288`, `finalize_exec(bprm)` at `fs/binfmt_elf.c:1378`, and `START_THREAD(elf_ex, regs, elf_entry, bprm->p)` at `fs/binfmt_elf.c:1379`. `START_THREAD()` defaults to `start_thread()` at `include/linux/elf.h:26`, which installs the new instruction pointer and stack pointer in `struct pt_regs`. When this function returns to `bprm_execve()`, the registers no longer describe the old program.

### 9.3.8 Scripts and miscellaneous formats

`load_script()` at `fs/binfmt_script.c:34` is the simplest handler. It checks the first two bytes for `#!`, parses the interpreter path and optional argument while tolerating an unterminated buffer, refuses an exec whose path will be inaccessible, and then rewrites the argument stack: `remove_arg_zero()` drops the original `argv[0]`, and `copy_string_kernel()` inserts the interpreter name, the optional argument, and the script filename in reverse order. It calls `bprm_change_interp()` to update the reported name, opens the interpreter with `open_exec()`, and stores it in `bprm->interpreter`. It returns success, and `exec_binprm()` restarts dispatch with the interpreter as the new executable.

`load_misc_binary()` at `fs/binfmt_misc.c:146` performs a similar rewrite based on user-registered rules. Because `init_misc_binfmt()` used `insert_binfmt()`, its handler runs first and can intercept a file before the ELF or script handlers see it. Both handlers illustrate the same design principle: a format handler need not produce a final address space; it only needs to transform the `struct linux_binprm` into something another handler can claim.

#### 9.3.8.1 BPF-selected interpreters for misc binaries

Static `binfmt_misc` rules bind one fixed magic or extension to one fixed interpreter at registration time. **Since 7.4:** A `B` entry type delegates both the match decision and the interpreter choice to a BPF `struct_ops` handler, gated by `CONFIG_BINFMT_MISC_BPF` at `fs/Kconfig.binfmt:171-183`: a `bool` depending on `BINFMT_MISC=y`, `BPF_SYSCALL`, `BPF_JIT`, and `DEBUG_INFO_BTF`, with no default and no defconfig line, so it is NOT SET in the reference build. `struct binfmt_misc_ops` at `include/linux/binfmt_misc.h:70-89` declares `bool (*match)(struct linux_binprm *bprm)`, `int (*load)(struct linux_binprm *bprm)`, and `char name[BINFMT_MISC_OPS_NAME_MAX]`. A handler is loaded as a `BPF_PROG_TYPE_STRUCT_OPS` map whose two callbacks must be sleepable (`bm_bpf_check_member()` at `fs/binfmt_misc_bpf.c:356-371`); `bm_bpf_ops__match()` and `bm_bpf_ops__load()` at `:340-348` provide typed no-op stubs for CFI, and `bm_bpf_validate()` at `:391` requires both members. Registration is scoped to a user namespace: `struct bm_bpf_ops_reg` at `:37-42` links the ops, its `struct bpf_link`, and `struct user_namespace *user_ns` on `bm_bpf_ops_list`, and `binfmt_misc_get_ops()` at `:76` looks up a handler only in the same user namespace as the `binfmt_misc` instance, never in an ancestor namespace.

A `B` entry is registered with `:entry:B::::<handler-name>:` (or with `D` to create it disabled while interpreters are bound), as documented at `fs/binfmt_misc_bpf.c:1-19`. `create_entry()` at `fs/binfmt_misc.c:913-918` rejects `B` unless `CONFIG_BINFMT_MISC_BPF` is enabled, sets `MISC_FMT_BPF_BIT`, and parses the handler name into `e->bpf_ops_name` at `:940-946`; `e->bpf_ops` in `struct binfmt_misc_entry` at `:110-126` is filled by `binfmt_misc_get_ops()` at `:1479-1482`. A `B` entry carries no invocation flags at registration (`:956-964`), because its load program chooses them per exec. During dispatch, `search_binfmt_handler()` at `:189-225` calls `e->bpf_ops->match(bprm)` at `:209` in registration order with first-match-wins semantics. `entry_select_interpreter()` at `:445-477` then stages `bprm->bpf_interps = &e->interps` and calls `e->bpf_ops->load(bprm)` at `:462`; failing to select an interpreter yields `-ENOEXEC`, while a committed match fails the exec rather than falling through to later handlers. The load program calls the kfuncs `bpf_binprm_set_interp()` at `fs/binfmt_misc_bpf.c:133` for an absolute interpreter path or `bpf_binprm_select_interp()` at `:182` for one of the entry's pre-opened bound interpreters, and `bpf_binprm_set_flags()` at `:284` for `BPF_BINPRM_PRESERVE_ARGV0`, `BPF_BINPRM_EXECFD`, `BPF_BINPRM_CREDENTIALS`, `BPF_BINPRM_TRANSPARENT`, or `BPF_BINPRM_LOADER`. `bm_bpf_kfunc_filter()` at `:313-327` restricts all four kfuncs to the `load` callback of a `struct binfmt_misc_ops` program, and `entry_invocation_flags()` at `fs/binfmt_misc.c:496-521` translates `bprm->bpf_flags` into the static `MISC_FMT_*` flags that the rest of the dispatch already understands. The BPF verifier and `struct_ops` machinery are described in [Chapter 28, Tracing and observability](28-tracing-and-observability.md).

### 9.3.9 Reading personality back

`personality()` at `kernel/exec_domain.c:38` is a two-line syscall body. It saves `current->personality` into `old`, calls `set_personality(personality)` unless the argument is `0xffffffff`, and returns `old`. The special value `0xffffffff` is therefore a pure query: it changes nothing and returns the current value. The `set_personality()` macro at `include/linux/personality.h:15` is a direct assignment, so the syscall performs no validation and no table lookup.

`kernel/exec_domain.c` is exactly 46 lines. Its only other content is the `/proc/execdomains` implementation, guarded by `CONFIG_PROC_FS`: `execdomains_proc_show()` at `kernel/exec_domain.c:24` emits one hard-coded line, `0-0\tLinux           \t[kernel]`, and `proc_execdomains_init()` at `kernel/exec_domain.c:30` creates the file with `proc_create_single()`. There is no registration table, no per-domain handler array, and no module interface. The file exists for compatibility with tools that read it, not because the kernel still uses a table.

### 9.3.10 A worked trace: a dynamically linked position-independent executable

It is useful to follow one concrete case end to end. Consider a shell launching a typical modern user program: an `ET_DYN` ELF with a `PT_INTERP` entry naming the dynamic loader. The shell calls `execve()`, whose `SYSCALL_DEFINE3(execve, ...)` entry at `fs/exec.c:2030` declares a scoped `CLASS(filename, name)` cleanup variable at `fs/exec.c:2035` to acquire the filename and reaches `do_execveat_common()`.

`alloc_bprm()` opens the file with `__FMODE_EXEC`, allocates a `struct linux_binprm`, allocates a new `struct mm_struct`, creates a temporary stack VMA with `create_init_stack_vma()`, and snapshots `RLIMIT_STACK`. `do_execveat_common()` counts the arguments and environment, copies them into the temporary stack region, and calls `bprm_execve()`. That function stages credentials, evaluates `no_new_privs`, and enters `exec_binprm()`.

`search_binary_handler()` fills `bprm->buf` with `prepare_binprm()` and offers it to each format. The `binfmt_misc` handler declines because there are no matching rules; the script handler declines because the first two bytes are not `#!`; `load_elf_binary()` accepts because `ELFMAG` matches and `elf_check_arch()` succeeds. The loader reads the program headers and discovers `PT_INTERP`, opens the loader, and reads its headers. It also finds `PT_GNU_STACK` with `PF_R | PF_W`, setting `EXSTACK_DISABLE_X`.

All checks pass, so `begin_new_exec()` is called. This is the point of no return: the thread group is reduced to one thread, file descriptors are unshared, `O_CLOEXEC` descriptors are closed, signal handlers are flushed, the new address space is installed with `exec_mmap()`, and the staged credentials are committed. Back in the loader, `SET_PERSONALITY2()` resets the 64-bit ABI state, `PF_RANDOMIZE` is set unless `ADDR_NO_RANDOMIZE` is present, and `setup_new_exec()` chooses the mmap layout.

`setup_arg_pages()` moves the argument stack to `STACK_TOP`. The mapping loop then sees `ET_DYN` with an interpreter, sets `load_bias = ELF_ET_DYN_BASE + arch_mmap_rnd()`, and maps the first `PT_LOAD` with `MAP_FIXED_NOREPLACE`. Subsequent `PT_LOAD` segments use `MAP_FIXED` at the computed bias. `load_elf_interp()` maps the dynamic loader's own segments and returns its load address. `create_elf_tables()` writes `AT_PHDR`, `AT_BASE`, `AT_ENTRY`, `AT_SECURE`, `AT_RANDOM`, and the rest onto the stack. `set_binfmt(&elf_format)`, `finalize_exec()`, and `START_THREAD()` complete the transaction. The first instruction the CPU executes after returning to user space is in the dynamic loader, which uses `AT_BASE` to relocate itself and `AT_PHDR` to discover what to link.

### 9.3.11 A worked trace: a script with a shebang

A script takes a different path through the same loop. The file begins with `#!/usr/bin/env python3`, so the ELF handler returns `-ENOEXEC` and `load_script()` claims it. The handler parses the interpreter path `/usr/bin/env` and the optional argument `python3`, calls `remove_arg_zero()` to discard the shell-supplied `argv[0]`, and pushes three strings onto the argument stack in reverse order: the interpreter name as the new `argv[0]`, the optional argument, and the original script path. It calls `bprm_change_interp()` so `/proc` reports the interpreter rather than the script, opens the interpreter with `open_exec()`, stores it in `bprm->interpreter`, and returns success.

No address space has been replaced yet. `exec_binprm()` sees `bprm->interpreter` set, moves the interpreter file into `bprm->file`, releases the script file, and calls `search_binary_handler()` again. This time the ELF handler recognizes the image, and the full ELF path described above runs. The depth counter permits up to six iterations, which is enough for chains such as a script invoking a wrapper that invokes another interpreter, but bounded so that a self-referential shebang fails with `-ELOOP` instead of hanging.

The script case also shows why `bprm->executable` is separate from `bprm->file`. If `AT_EXECFD` was requested, `alloc_bprm()` sets `have_execfd`, and the first `open_exec()` result is preserved rather than released. When `begin_new_exec()` finally runs for the ELF interpreter, it installs that original file as a descriptor so the interpreter can read the script body. Without this separation, the interpreter would receive a descriptor for itself rather than for the program it was asked to run.

### 9.3.12 Failure paths and recovery

Most failures occur before the point of no return and are ordinary error returns. `do_execveat_common()` uses `goto out_free` to call `free_bprm()`, which releases the new mm, the staged credentials, the executable file, the generated `fdpath`, and any interpreter string allocated by `bprm_change_interp()`. It then calls `putname()` on the filename and returns the error to user space. The caller's address space, credentials, and descriptors are untouched.

Failures inside `search_binary_handler()` are similarly recoverable as long as they return before `begin_new_exec()`. The `out_free_dentry`, `out_free_file`, and `out_free_ph` labels at `fs/binfmt_elf.c:1385` release the interpreter headers, the interpreter file, and the program-header array in the right order. The `exe_file_allow_write_access()` call before `fput()` reverses the `exe_file_deny_write_access()` performed in `do_open_execat()`.

The dangerous window starts at `point_of_no_return = true` in `begin_new_exec()`. `de_thread()` may fail if a fatal signal arrives while other threads are being killed, and `exec_mmap()` may fail if a memory allocation fails or a killable lock is interrupted. These failures still return through `bprm_execve()`, but the `out:` label notices `point_of_no_return` and forces `SIGSEGV` if no fatal signal is already pending. The task cannot continue as the old program because `de_thread()` and `exec_mmap()` may already have destroyed parts of it.

A distinct failure mode is the interpreter loop exceeding its depth budget. Because no address space has been committed at that point, `exec_binprm()` simply returns `-ELOOP` and the common cleanup runs. This is why the loop bound is placed in `exec_binprm()` rather than in any one format handler: only the loop knows how many rewrites have occurred in total.

### 9.3.13 Observability and tracing

The exec path exposes several observation points. `trace_sched_prepare_exec()` at `fs/exec.c:1146` fires before the old task state is flushed, so tracers can still see the old comm and credentials. `trace_sched_process_exec()` at `fs/exec.c:1835` fires after `exec_binprm()` succeeds, with the old pid recorded for rename detection. `ptrace_event(PTRACE_EVENT_EXEC, ...)` at `fs/exec.c:1836` notifies tracers that the executable changed. `proc_exec_connector()` updates the procfs connector used by process-event listeners. `audit_bprm()` emits audit records when auditing is enabled.

`user_events_execve()` at `fs/exec.c:1873` provides another notification channel for user-space tracing tools. The `sched_process_exec` tracepoint is the stable contract that most profiling tools rely on; the earlier `sched_prepare_exec` point exists specifically for tracers that need to capture state that is about to be destroyed. The ordering of these events is part of the API: a tool that records the new comm must use the later tracepoint, and a tool that records the old comm must use the earlier one.

The `personality()` syscall is observable through `/proc/<pid>/status` fields that expose execution-domain information indirectly, and through the flags that influence mmap layout and stack behavior. However, `/proc/execdomains` itself is now a fixed line, as described in section 9.3.9. A tool that once used that file to enumerate available ABIs will see exactly one entry regardless of the task's actual personality flags. This is a deliberate compatibility surface rather than a live registry.

### 9.3.14 execveat flags and the executability check

`do_open_execat()` at `fs/exec.c:769` accepts exactly three flags: `AT_SYMLINK_NOFOLLOW`, `AT_EMPTY_PATH`, and `AT_EXECVE_CHECK`. Any other bit in the `flags` argument produces `-EINVAL` at `fs/exec.c:782`. `AT_SYMLINK_NOFOLLOW` removes `LOOKUP_FOLLOW` from the open flags, and `AT_EMPTY_PATH` adds `LOOKUP_EMPTY`, which allows an empty pathname to refer to the descriptor itself. These are ordinary VFS lookup modifiers; exec does not interpret them beyond passing them to `do_filp_open()`.

`AT_EXECVE_CHECK` is different because it changes the meaning of the whole syscall. Defined at `include/uapi/linux/fcntl.h:191`, it asks the kernel to determine whether execution would be permitted without actually performing it. `bprm->is_check` is set from `flags & AT_EXECVE_CHECK` at `fs/exec.c:1568`. The comment at `fs/exec.c:1556` records what this implies: `security_file_open()` has already run with `__FMODE_EXEC`, so file-level access control is complete, but the kernel must not parse the file content or change the calling thread. `bprm_execve()` therefore stops immediately after `security_bprm_creds_for_exec()` when `is_check` is set, at `fs/exec.c:1862`, and returns success without entering `exec_binprm()`.

A consequence is that the LSM hooks named in the comment are not called for a check-only operation: `security_bprm_check()`, `security_bprm_creds_from_file()`, `security_bprm_committing_creds()`, and `security_bprm_committed_creds()` are all skipped. The intent is that an interpreter or dynamic linker can ask the kernel whether a file is allowed before investing work in parsing it, and then rely on the same answer when it performs the real exec. The securebits `SECBIT_EXEC_RESTRICT_FILE` and `SECBIT_EXEC_DENY_INTERACTIVE` described in `Documentation/userspace-api/check_exec.rst` let user space decide how strictly to enforce the result. This is a modern addition to the exec surface that does not change the core dispatch machinery; it simply short-circuits it at a well-defined point.

## 9.4 Interactions with other subsystems

The exec path is a consumer of nearly every core subsystem and a producer of very few long-lived objects of its own. The following links name the owning chapter for each cross-cutting mechanism; this chapter does not redefine them.

- [Chapter 3, Boot and initialization](03-boot-and-initialization.md) owns the transition from kernel init to userspace. `kernel_execve()` at `fs/exec.c:1966` is the in-kernel entry used for that transition; it builds the same `struct linux_binprm` and calls `bprm_execve()` without a userspace syscall frame.
- [Chapter 4, Processes and threads](04-processes-and-threads.md) owns `struct task_struct`, thread groups, and credentials. `de_thread()` reduces the thread group to one member, and `commit_creds()` installs the staged `struct cred`.
- [Chapter 6, System calls and entry](06-system-calls-and-entry.md) owns the syscall boundary, `struct pt_regs`, and the `SYSCALL_DEFINE*` machinery. This chapter begins at the C entry functions and does not describe trap handling.
- [Chapter 7, Signals](07-signals.md) owns signal dispositions and pending signals. `flush_signal_handlers()` resets caught signals to their defaults and `force_fatal_sig()` terminates a task that fails after the point of no return.
- [Chapter 12, Synchronization](12-synchronization.md) owns the locks used here: `binfmt_lock`, `cred_guard_mutex`, `exec_update_lock`, and the mmap lock.
- [Chapter 15, Process address space](15-process-address-space.md) owns `struct mm_struct`, `struct vm_area_struct`, `vm_mmap()`, `vm_brk_flags()`, and the mmap layout. This chapter describes only how exec chooses the arguments to those primitives.
- [Chapter 18, Virtual filesystem](18-virtual-filesystem.md) owns `struct file`, `struct filename`, dentries, mounts, and `do_filp_open()`. Exec opens files with `__FMODE_EXEC` but does not implement path lookup.
- [Chapter 22, File I/O and io_uring](22-file-io-and-io-uring.md) owns the asynchronous I/O subsystem. `begin_new_exec()` calls `io_uring_task_cancel()` at `fs/exec.c:1158` to cancel outstanding operations before the address space is replaced. `CONFIG_IO_URING` is `default y` at `init/Kconfig:1768-1776` and enabled by default in the reference build, absent as an explicit line from `arch/x86/configs/x86_64_defconfig`.
- [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md) owns `exec_task_namespaces()` and the user namespace used for credential mappings.
- [Chapter 27, Security and hardening](27-security-and-hardening.md) owns LSM hooks and capability checks. The `security_bprm_*` calls in this chapter are invocation points, not policy definitions.

The ownership boundary is strict in one direction that is easy to miss. The exec path does **not** decide whether a file may be executed in the abstract; that decision is spread across VFS permission checks, LSM hooks, mount flags, and the `no_new_privs` state, each owned elsewhere. What exec contributes is the ordering: it gathers those decisions into `bprm->unsafe`, `bprm->cred`, and `bprm->secureexec`, and commits them atomically at the point of no return.

A second boundary separates naming from loading. `getname()` copies a user path into kernel memory, and `do_filp_open()` resolves it to a `struct file`; both are VFS operations. Exec adds only the `__FMODE_EXEC` intent and the `MAY_EXEC` access mode, and the `path_noexec()` check that rejects files on `noexec` mounts. The `AT_EMPTY_PATH` and `AT_SYMLINK_NOFOLLOW` flags accepted by the execat open helper modify lookup behavior at `fs/exec.c:782`, but the lookup itself is not reimplemented here. This is why a mistake in an interpreter path is reported as an open failure rather than an exec failure: the exec path never owned that resolution.

A third boundary separates the exec transaction from the lifetime of the resulting program. Once `START_THREAD()` returns, this chapter's work is done. Page faults, subsequent `mmap()` calls, heap growth through `brk()`, and the eventual `exit()` all belong to [Chapter 15, Process address space](15-process-address-space.md) and [Chapter 4, Processes and threads](04-processes-and-threads.md). The `mm->start_code`, `mm->end_code`, `mm->start_data`, `mm->end_data`, `mm->start_brk`, and `mm->start_stack` fields written by `load_elf_binary()` are consumed by those later subsystems; they are not maintained by exec after the fact.

The exec path also interacts with restartable sequences through a small but necessary detail. `rseq_execve()` at `fs/exec.c:1870` resets the per-thread rseq state on success. The auxiliary vector entries `AT_RSEQ_FEATURE_SIZE` and `AT_RSEQ_ALIGN` added by `create_elf_tables()` tell the new program how much space the kernel expects for its rseq structure. This is a contract between exec and the userspace ABI, not a subsystem that exec implements.

> **Then and now:** Readers of 2.6-era material will remember table-driven execution domains, each with its own kernel-entry and signal-mapping handlers selected by a personality value. That table-driven mechanism no longer exists in Linux 7.4. `kernel/exec_domain.c` is a 46-line stub: the `personality()` syscall at `kernel/exec_domain.c:38` just reads and writes `current->personality`. The only `/proc/execdomains` output is the hard-coded Linux line emitted by `execdomains_proc_show()` at `kernel/exec_domain.c:26`. The compatibility flags that remain are plain bits in `task_struct.personality`, consumed directly by the loader and architecture code.

## 9.5 Configuration labels

The reference build is `arch/x86/configs/x86_64_defconfig`. A symbol absent from that file may still be enabled by a `default y` statement or a `select` in Kconfig; the state below describes the resulting reference build. None of the three symbols called out by the chapter brief has an explicit line in the defconfig, so all three are enabled by Kconfig default rather than by a defconfig entry.

| Symbol | Definition and default state | State in reference build | Where it matters here |
| --- | --- | --- | --- |
| `CONFIG_BINFMT_ELF` | `bool "Kernel support for ELF binaries"` at `fs/Kconfig.binfmt:5`, `depends on MMU`, `select ELFCORE`, `default y` at `fs/Kconfig.binfmt:9` | Enabled by default; absent as an explicit line in the defconfig | Builds the ELF loader and its main binary handler |
| `CONFIG_BINFMT_SCRIPT` | `tristate` at `fs/Kconfig.binfmt:99`, `default y` at line 101 | Enabled by default; absent as an explicit line in the defconfig | Builds the hash-bang interpreter loader |
| `CONFIG_PROC_FS` | `bool "/proc file system support" if EXPERT` at `fs/proc/Kconfig:2`, `default y` at `fs/proc/Kconfig:4` | Enabled by default; absent as an explicit line in the defconfig | Guards `/proc/execdomains` in `kernel/exec_domain.c` |
| `CONFIG_BINFMT_MISC` | `tristate "Kernel support for MISC binaries"` at `fs/Kconfig.binfmt:145` | `=y` explicit at `arch/x86/configs/x86_64_defconfig:61` | Builds the miscellaneous wrapper loader |
| `CONFIG_BINFMT_MISC_BPF` | `bool "BPF-selected interpreters for misc binaries"` at `fs/Kconfig.binfmt:171-183`, depends on `BINFMT_MISC=y`, `BPF_SYSCALL`, `BPF_JIT`, `DEBUG_INFO_BTF` | NOT SET; no default and no defconfig line | Compiles `fs/binfmt_misc_bpf.c` and the `B` entry type |
| `CONFIG_BPF` | hidden `bool` at `kernel/bpf/Kconfig:4-6`, `select`ed by `CONFIG_NET=y` at `net/Kconfig:10` | `=y` by `select`; no defconfig line | Satisfies `CONFIG_BINFMT_MISC_BPF`'s general BPF dependency, not its JIT/syscall/BTF dependencies |
| `CONFIG_MMU` | `def_bool y` at `arch/x86/Kconfig:356` | Enabled by default; absent as an explicit line in the defconfig | Selects the VMA-based branch of the binary-parameter structure and argument-page setup |
| `CONFIG_COREDUMP` | `bool "Enable core dump support" if EXPERT`, `default y` at `fs/Kconfig.binfmt:185` | Enabled by default; absent as an explicit line in the defconfig | Adds core-dump fields to the binary-format descriptor |
| `CONFIG_ELF_CORE` | `bool`, `default y` at `init/Kconfig:1660`; also selected by the ELF loader option | Enabled by default and selected; absent as an explicit line in the defconfig | Builds ELF core-dump support |
| `CONFIG_RSEQ` | `bool "Enable rseq() system call" if EXPERT`, `default y`, `depends on HAVE_RSEQ` at `init/Kconfig:1833` | Enabled by default; absent as an explicit line in the defconfig | Adds rseq auxiliary-vector entries |
| `CONFIG_IO_URING` | `bool "Enable IO uring support" if EXPERT`, `default y` at `init/Kconfig:1768-1776` | Enabled by default; absent as an explicit line in the defconfig | Enables the io_uring task cancellation call in exec |

With `CONFIG_BINFMT_ELF` disabled, the kernel cannot load ELF images at all; the `default y` makes that configuration unusual but legal for specialized builds. With `CONFIG_BINFMT_SCRIPT` disabled or built as a module that has not yet loaded, `#!` files return `-ENOEXEC` instead of being rewritten to their interpreters. With `CONFIG_PROC_FS` disabled, the entire `execdomains_proc_show()` and `proc_execdomains_init()` block disappears at compile time; the `personality()` syscall at `kernel/exec_domain.c:38` is unaffected because its definition lives outside that conditional block. These are build-time shapes of the same code paths, not different mechanisms.

`CONFIG_COREDUMP` and `CONFIG_ELF_CORE` are worth separating. The former controls whether `struct linux_binfmt` has the two core-dump fields at all; the latter controls whether `elf_format.core_dump` points to `elf_core_dump()` or is replaced by a null pointer through the `#else` branch at `fs/binfmt_elf.c:77`. In the reference build both are enabled, so a failing ELF program can produce a core file whose notes are assembled by `fill_note_info()` at `fs/binfmt_elf.c:1815`. The subsequent `vfs_coredump()` negotiation with a coredump server — sparse `COREDUMP_RECORD_ZERO` records and server-selected `coredump_ack->memory_types` — is explained in §7.3.8 of [Chapter 7, Signals](07-signals.md).

There is no `CONFIG_ABI` symbol in this tree. The ABI knobs are the personality flags in `include/uapi/linux/personality.h` and the architecture selects such as `CONFIG_X86_X32` that change which syscall tables are compiled; neither is a general ABI-domain option. Reading `/proc/execdomains` therefore tells you nothing about the active personality beyond the fixed Linux line; the authoritative value is the one returned by `personality()`.

The `CONFIG_MMU` row deserves a note because it changes the shape of a core structure rather than enabling a whole subsystem. With `CONFIG_MMU` enabled, which is unconditional on x86-64, `struct linux_binprm` uses `vma`, `vma_pages`, and `argmin` to build arguments in a real address space. The `#else` branch at `include/linux/binfmts.h:33-36` defines `MAX_ARG_PAGES` and replaces those with a fixed `struct page *page[MAX_ARG_PAGES]` array and a separate `transfer_args_to_stack()` implementation at `fs/exec.c:735`. The chapter describes only the MMU branch, because that is the branch the reference build compiles; the other branch exists for architectures without virtual memory and is outside the x86-64 scope of this book.

`CONFIG_BINFMT_MISC` is the only format option with an explicit defconfig line, and it is `=y`, not `=m`. That means the registry filesystem is always built in for the reference build, though it must still be mounted by user space before rules can be added. If it were `=m`, the `insert_binfmt()` call would not run until the module loaded, and scripts and ELF files would be handled by their own handlers in the meantime. The `default y` options behave differently: they are enabled by Kconfig because no defconfig line overrides them, but a downstream configuration could disable them explicitly. A kernel with `CONFIG_BINFMT_SCRIPT` disabled would still be able to run ELF programs; it would simply return `-ENOEXEC` for `#!` files.

Finally, the `default y` state of `CONFIG_PROC_FS` is what makes the `execdomains` file exist in the reference build. The conditional block at `kernel/exec_domain.c:23` covers both the show function and the init function, so disabling procfs removes the file entirely without affecting the syscall. This is a useful illustration of the general rule stated at the start of this section: a Kconfig default can determine whether a user-visible interface exists even when no defconfig line mentions it.

## 9.6 Further reading

These documents are part of the kernel source tree and describe adjacent contracts. They are starting points rather than substitutes for the source files cited above; the code remains authoritative where a document lags a change. For a reader tracing a single exec, the quickest route is to start from the execve syscall definition at `fs/exec.c:2030` and follow the call chain in section 9.3 in order, consulting the auxiliary-vector document when reaching the table builder.

- `Documentation/admin-guide/binfmt-misc.rst` — the user-facing format for registering wrappers through the binfmt_misc filesystem, including magic, extension, and name matching and the flags that affect credential handling.
- `Documentation/userspace-api/ELF.rst` — the ELF-related auxiliary vector entries and how user space is expected to consume them.
- `Documentation/arch/x86/elf_auxvec.rst` — the x86-specific auxiliary vector layout, including `AT_SYSINFO` and platform entries.
- `Documentation/userspace-api/check_exec.rst` — the `AT_EXECVE_CHECK` flag and securebits used by interpreters to perform a non-mutating executability check.
- `Documentation/filesystems/proc.rst` — the procfs interfaces that expose process state, including the environment and command-line views updated by exec.

A final orientation note for readers moving between the source and this chapter. The exec path is spread across three files that are worth reading in this order: `fs/exec.c` for the common transaction, `fs/binfmt_elf.c` for the format-specific work, and `kernel/exec_domain.c` for the personality syscall. The first file is the largest and contains several helpers that look like format handlers but are really argument and address-space utilities; the second contains both the loader and the core dumper, which share structure definitions but not control flow. The core-dump half of `fs/binfmt_elf.c` begins at `elf_core_dump()` at `fs/binfmt_elf.c:1995` and is reached through the `core_dump` pointer of `elf_format` rather than through `load_binary()`. It is adjacent to this chapter's subject but not part of the exec path; the dumpability decisions made here determine whether it can run, while its internal notes format belongs elsewhere.

For readers interested in the historical shape of the mechanism, the most striking difference is not in the ELF loader, which has kept the same overall structure for many years, but in the personality layer. The `exec_domain.c` file in this tree is short enough to read in one sitting, and its shortness is the point: the ABI compatibility mechanism has been reduced to a handful of flags and a fixed procfs line. Everything else that once lived there has either moved into architecture code or disappeared. Reading that file immediately after the large dispatch loop in `search_binary_handler()` makes the contrast clear and helps explain why the two mechanisms are described at such different lengths in this chapter.
