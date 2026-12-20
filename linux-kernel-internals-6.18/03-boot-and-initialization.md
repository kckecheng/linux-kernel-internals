# Chapter 3: Boot and initialization

This chapter follows the x86-64 kernel from the moment firmware hands control to a boot loader through the first execution of a user-space program, establishing the canonical names — `startup_64()`, `start_kernel()`, `rest_init()`, and the initcall levels — that the rest of the book uses as anchors. This chapter implements its own material and consumes C1 via [Chapter 6, System calls and entry](06-system-calls-and-entry.md) and C2 via [Chapter 4, Processes and threads](04-processes-and-threads.md).

Validated against: Linux 6.18.x (x86_64)

## 3.1 Why boot and initialization deserve a chapter

Boot is the one path in the kernel where the machine state is defined almost entirely by something outside the kernel. Before the first instruction of the kernel image executes, the processor is in a state chosen by firmware and a boot loader: memory controllers are trained, a physical memory map exists, a stack may or may not be available, paging may be off or on, and a block of parameters describing all of this sits at a physical address the loader has chosen. The kernel's first job is to make that arbitrary starting state deterministic: establish a stack, a descriptor table, and a page table it controls; find out how much memory exists and where; and then run a long, carefully ordered sequence of subsystem constructors until a scheduler, an interrupt subsystem, a filesystem root, and a first user process all exist.

That ordering is the reason this chapter exists as a named landmark in the book. The initialization code is not a flat list of independent steps. It is a sequence with hard dependencies: the allocator cannot be used before the boot memory allocator has been handed its regions, interrupts cannot be enabled before the interrupt descriptor table and the timekeeping subsystem are ready, work items cannot execute before worker threads exist, and user space cannot be entered before the root filesystem has been mounted. When a later chapter says "initialized at boot," it is referring to a specific point in this sequence, and the point matters. Establishing the vocabulary for those points once, with exact source locations, prevents a great deal of hand-waving later.

There is also a structural split worth understanding from the start. The boot path has an architecture-specific half and a generic half, and the boundary between them is precise. The architecture-specific half lives under `arch/x86/` and includes both assembly entry points, the early page-table construction, the parsing of the boot protocol structure, and the function `setup_arch()`. The generic half lives in `init/main.c` and begins at `start_kernel()`. A single call crosses the boundary: `x86_64_start_reservations()` in `arch/x86/kernel/head64.c` calls `start_kernel()` after the x86-specific early setup is complete. Everything after that call is common to all architectures that Linux supports, even though this book follows only the x86-64 instantiation of it.

A reader should also keep in mind the distinction between a symbol and the idea it represents. When this chapter writes `startup_64()`, it means one of two specific assembly labels, both of which happen to share that name but live in different files and serve different phases. Confusing them is a common source of error, which is why section 3.4 treats them separately and cites their full kernel-relative paths on first use. Similarly, `rest_init()` is a specific static function in `init/main.c`, not a generic name for "the rest of boot." Precision about names is not pedantry here; it is what makes the sequence checkable against the source tree.

A second reading habit is to distinguish an invariant from a convention. An invariant is something the boot code may rely on without checking: the presence of a valid `struct boot_params` pointer in RSI at the 64-bit entry, the existence of an identity mapping that covers the kernel image, and the fact that local interrupts are disabled when `start_kernel()` begins. A convention is something that could be changed by a different configuration or a different boot loader: whether the image was loaded above 4 GiB, whether the initial archive was supplied by firmware or by the loader, and which of the fallback init paths exists on the eventual root filesystem. The early code spends a great deal of effort converting conventions into invariants, and much of the apparent complexity of boot is simply that conversion. Once a property has been promoted to an invariant, later code can use it freely, which is why the sequence has a shape rather than being a bag of unrelated calls.

This also explains why boot code is unusually defensive about ordering. A convention that is violated early does not fail at the point of violation; it fails later, often in a subsystem whose initialization code looks correct in isolation. A memory map that was not reserved before the allocator started produces a crash during an unrelated allocation. An interrupt that was enabled before the descriptor table was ready produces a fault with no useful stack trace. A work item that was queued before the worker threads existed produces a hang. Diagnosing such failures means reasoning about the sequence as a whole, which is the skill this chapter is meant to build. The labeled phases in section 3.6 and the initcall levels in section 3.8 are the tools that make that reasoning tractable.

The chapter stays within definite boundaries. It describes the boot protocol and the handoff from firmware, but it does not describe firmware itself or the internal design of a boot loader. It describes the early page tables far enough to explain the handoff from the paging vocabulary of [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md), but it does not re-derive the page-table walker or the translation-lookaside behavior. It establishes the names of the scheduler, workqueue, interrupt, and filesystem initialization calls because they are part of the ordered sequence, but it leaves the mechanisms they initialize to their owning chapters. The goal is to make the reader comfortable navigating the first seconds of kernel life and to provide a stable set of references that later chapters can cite without repeating this material.

## 3.2 The firmware handoff and the boot protocol

### 3.2.1 What the loader gives the kernel

The kernel does not discover the machine from scratch. A boot loader has already done a substantial amount of work: it has read the kernel image from a storage device or over a network, placed it at a physical address, and prepared a small data structure that describes the machine. On x86-64 this structure is the zero page, formally `struct boot_params` and defined in `arch/x86/include/uapi/asm/bootparam.h`. The loader writes a pointer to it into the RSI register immediately before transferring control. Both 64-bit entry points preserve that pointer, first in R15 and then in a callee-saved register across early C calls, because nearly every early subsystem needs to read something from it.

The definition of `struct boot_params` is intentionally stable because it is an interface to external software. Its fields are laid out at fixed offsets: `screen_info` at the start, `apm_bios_info` next, then a series of fields including `acpi_rsdp_addr`, `efi_info`, `e820_entries`, `eddbuf_entries`, and a `hdr` field of type `struct setup_header`. The `hdr` field is the setup header, also defined in `arch/x86/include/uapi/asm/bootparam.h`, and it carries the fields the loader reads to decide how to load the image: a protocol version, a loader identifier, load flags, a kernel alignment, a flag saying whether the image is relocatable, the size of the area to allocate, a preferred address, and a pointer to the kernel command line. The remaining fields of `struct boot_params` carry the memory map, the EFI information, and assorted firmware tables. The details of the interface are documented in `Documentation/arch/x86/boot.rst`, which is the authoritative reference for the protocol version and every field.

Two consequences of this design matter for understanding the code. First, the kernel treats the structure as read-only input during the earliest phase and copies it into kernel-owned storage as soon as it safely can. The function `copy_bootdata()` in `arch/x86/kernel/head64.c` performs that copy, and `boot_params` becomes the in-kernel copy used for the rest of boot. Second, the memory map is not discovered by probing hardware at this stage; it is read from the loader's E820-derived table. The function `e820__memory_setup()` in `arch/x86/kernel/e820.c` installs that map, and `early_reserve_memory()` in `arch/x86/kernel/setup.c` marks the regions the kernel itself occupies before any dynamic allocation begins. The ordering — reserve first, then add memory to the boot allocator — is why `setup_arch()` looks the way it does.

### 3.2.2 UEFI and the EFI stub

On a modern x86-64 system the path from firmware to the kernel normally passes through the EFI boot stub. When `CONFIG_EFI_STUB` is enabled, the compressed kernel image is itself an EFI application. Firmware loads it and calls its EFI entry point; the stub uses firmware services to obtain the memory map, to convert the command line into the format the boot protocol expects, and to fill in `struct boot_params` before jumping to the kernel's 64-bit entry. The `CONFIG_EFI` and `CONFIG_EFI_MIXED` options control this path, and all three are enabled in the reference build defined by `arch/x86/configs/x86_64_defconfig`.

The EFI stub is worth mentioning here because it explains why the kernel can assume it starts in long mode with an identity mapping already present. A boot loader that enters through the 64-bit entry point must provide an identity-mapped page table covering the kernel, the zero page, and the command line. The comment at the compressed entry point states this requirement explicitly. The kernel does not build that first mapping itself; it inherits one and then replaces it with mappings it controls. This is the first of several places where boot code accepts a temporary structure from outside and then discards it once the kernel's own structures are ready.

The trust boundary is worth making explicit. The kernel trusts the loader for the correctness of the memory map and for the existence of the identity mapping, but it does not trust the loader for the contents of every parameter. `sanitize_boot_params()` clears flags that only the kernel should set, and `parse_boot_params()` in `arch/x86/kernel/setup.c` checks the setup data records before using them. The distinction is practical: the loader is the only source of information about physical memory, so the kernel has no alternative but to believe it, but the loader may be buggy or may have been influenced by a previous boot stage, so fields that affect kernel-internal state are validated or overwritten. A similar split appears in the command line: the loader supplies the string, but the kernel decides which parts of it are allowed to change early state.

The loader may also place the kernel above the 4 GiB boundary, and it may or may not have enabled the 57-bit linear-address layout. The boot protocol carries flags that describe both cases, and the early code reconciles them before it does any decompression. That reconciliation is the job of `configure_5level_paging()` in `arch/x86/boot/compressed/pgtable_64.c`, which uses a small trampoline in low memory because the control-register bit that selects the layout cannot be changed while long mode is active. The paging vocabulary — four levels versus five, the meaning of the LA57 feature bit, and the names of the address-space constants — is established in [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md) and is not repeated here.

The trampoline is a good illustration of how constrained early boot really is. It must live in low physical memory because the code that switches the layout is executing without long mode and therefore cannot use a 64-bit CR3 value. It must be placed where the loader is known not to have put the kernel or the ramdisk, which is why the boot protocol reserves a region for it. And it must be temporary, because the final kernel page tables are built later in `setup_arch()` with the layout already settled. A reader who sees a minor page table constructed only to be discarded a few milliseconds later should not treat it as waste: at this stage there is no other memory that is both accessible and safe to use.

### 3.2.3 The command line and the loader identifier

The kernel command line is a NUL-terminated string whose physical address is stored in the setup header. The loader places it somewhere in memory; the early code copies it into a kernel buffer so that later parsing can modify it without touching the loader's copy. `setup_command_line()` in `init/main.c` maintains three views of the command line: the saved copy, the static copy used for parameter parsing, and the copy of arguments destined for user space. The distinction matters because boot parameters are consumed at different levels. Some are marked early and are parsed before the allocator exists; others are matched per initcall level; and still others survive into the environment of the first process.

The loader identifier in the setup header records which boot loader handed off the machine. The kernel uses it for a handful of quirk workarounds, but it is not a general mechanism and should not be mistaken for one. More important is the set of load flags, which tell the kernel whether the command line is present, whether the ramdisk is loaded high, and whether the image was loaded by a 64-bit-capable loader. These flags are consumed by `sanitize_boot_params()` in `arch/x86/boot/compressed/misc.c` before decompression and by the setup code later. Reading the flags early is necessary because a flag that says the ramdisk is above 4 GiB changes where the kernel expects to find it.

The three views of the command line deserve a closer look because they are a small example of a pattern that recurs throughout boot. The saved copy, held in `saved_command_line`, is never modified and is what appears in debug output. The static copy is what `parse_args()` rewrites while matching parameters, because parsing replaces separators with NUL bytes. The init copy is accumulated from arguments after the double dash and from the `extra_init_args` hook, and is eventually passed to the first user process. Keeping these separate is not redundant: a parameter parser must be free to destroy its input, a diagnostic path must be able to print the original, and user space must receive only the arguments intended for it. The same pattern — a pristine input, a mutable working copy, and a transformed output — appears in the boot parameter handling, the E820 map handling, and the initcall parameter matching described in section 3.8.

### 3.2.4 Where the initramfs comes from

The initial RAM filesystem is not part of the kernel image in the usual build. It is a separate archive, built from a user-supplied list of files and appended to the image or loaded by the boot loader, whose physical address and size are recorded in `struct boot_params`. During `setup_arch()`, the functions `early_reserve_initrd()` and `reserve_initrd()` in `arch/x86/kernel/setup.c` reserve that region in the boot allocator and compute the virtual addresses `initrd_start` and `initrd_end`. If the archive sits at a physical address that cannot be reached through the direct mapping, `relocate_initrd()` copies it into a suitable range first. The whole path is gated by `CONFIG_BLK_DEV_INITRD`, which is enabled in the reference build.

The distinction between an initrd and an initramfs is historical in the code: the older term survives in variable names such as `initrd_start` and in the `CONFIG_BLK_DEV_INITRD` symbol, while the mechanism is what user space sees as an initramfs. Later chapters own the filesystem implementation behind it; this chapter only needs to know that the archive is located and reserved during architecture setup, and that a flag in the command line can name a program inside it to execute as the first process. The handoff to that program is described in section 3.7.

## 3.3 Key data structures

### 3.3.1 The boot parameter block

`struct boot_params` in `arch/x86/include/uapi/asm/bootparam.h` is the central data structure of the handoff. It is not a kernel-internal abstraction in the usual sense: it is a wire format shared with boot loaders and firmware, which is why its fields carry explicit offsets in comments and why its definition lives under a `uapi` include directory. The fields relevant to this chapter fall into three groups. The first group describes the machine: `e820_entries` counts the entries in the memory map, `acpi_rsdp_addr` points to the ACPI root system description pointer, and `efi_info` carries EFI-provided data. The second group describes the image: the embedded `hdr` of type `struct setup_header` holds the load flags, alignment, and command-line pointer. The third group describes early userspace: the ramdisk image and size fields, including their 64-bit extensions, tell the kernel where the initial archive lives.

`struct setup_header` is the part of the boot parameter block that the loader must understand. Its fields include `setup_sects`, `root_flags`, `syssize`, `ram_size`, `vid_mode`, `root_dev`, `boot_flag`, `jump`, `header`, `version`, `type_of_loader`, `loadflags`, `setup_move_size`, `code32_start`, `ramdisk_image`, `ramdisk_size`, `bootsect_kludge`, `heap_end_ptr`, `ext_loader_ver`, `ext_loader_type`, `cmd_line_ptr`, `initrd_addr_max`, `kernel_alignment`, `relocatable_kernel`, `min_alignment`, `xloadflags`, `cmdline_size`, `hardware_subarch`, `hardware_subarch_data`, `payload_offset`, `payload_length`, `setup_data`, and `pref_address`. The current protocol version is 2.15, as documented in `Documentation/arch/x86/boot.rst`; the version field and the `xloadflags` field together tell the kernel which of the later fields are meaningful.

Reading these fields in the source is more informative than memorizing them, because the comments record which ones are load-bearing. The `loadflags` field carries a bit that says whether the kernel is relocatable and a bit that says whether the command line is present; the `xloadflags` field extends that with bits for a 64-bit loader and for a ramdisk above 4 GiB. The `kernel_alignment` and `init_size` fields tell the decompression code where it may place the uncompressed image without overwriting itself. The `pref_address` field expresses a loader preference, not a requirement. Understanding which fields are requirements and which are preferences is the key to reading the relocation logic in `arch/x86/boot/compressed/head_64.S`: the code honors the preferred address when it is safe and falls back to the compiled-in load address otherwise.

### 3.3.2 The initial task and the process structures

The boot thread is not created by `fork()`. It is a statically allocated `struct task_struct` named `init_task`, defined in `init/init_task.c`, and the boot stack is a statically allocated region as well. The first thing `start_kernel()` does with it is call `set_task_stack_end_magic()`, which writes a sentinel at the end of the stack so that overflow detection has a reference value. The full definition of `struct task_struct` and the story of process creation belong to Chapter 4, Processes and threads; this chapter needs only the fact that a valid task and stack exist before the first C function is called, and that the same task later becomes the idle thread.

Two more tasks are created during `rest_init()`. The function `user_mode_thread()` creates the task that will become PID 1, running `kernel_init()`, and `kernel_thread()` creates the kthread daemon running `kthreadd()`. Both are described in detail in the process chapter; here they are landmarks in the sequence. The completion used to order them is `kthreadd_done`, declared with `DECLARE_COMPLETION` in `init/main.c` and of type `struct completion`. The init task waits on that completion before it proceeds, which is how the kernel guarantees that the thread-creation machinery is usable before the first user process asks for a thread.

The state of the system during boot is tracked by the global `system_state` variable, whose type is declared in `include/linux/kernel.h`. It takes the values `SYSTEM_BOOTING`, `SYSTEM_SCHEDULING`, `SYSTEM_FREEING_INITMEM`, and `SYSTEM_RUNNING` in that order. Each transition is a public statement about which kernel services are safe: `SYSTEM_SCHEDULING` is set in `rest_init()` after the scheduler and kthreadd are ready, `SYSTEM_FREEING_INITMEM` is set in `kernel_init()` just before boot-time memory is released, and `SYSTEM_RUNNING` is set after that release and after page-table isolation has been finalized. Code throughout the tree branches on this variable, which is why the ordering of the assignments is part of the boot contract rather than an implementation detail. A concrete example is the `PF_NO_SETAFFINITY` flag set on the init task: it is cleared implicitly once `sched_init_smp()` has assigned the allowed CPUs, and code that reads task affinity before that point sees a deliberately restricted view. Another is the assertion that RCU is safe only after `rcu_scheduler_starting()`; before it, a context-switch path would try to use RCU machinery that has not been told the scheduler exists. The state variable is the public record of which of these promises currently hold.

### 3.3.3 Initcall tables and their section boundaries

The initcall mechanism is a table of function pointers placed into linker sections by macros. The relevant types are declared in `include/linux/init.h`: `initcall_t` is a pointer to a function returning `int` and taking no arguments, and `initcall_entry_t` is either that same pointer type or a relative-offset integer, depending on whether the configuration uses relative pointers. The helper `initcall_from_entry()` converts a table entry into a callable pointer. These are typedefs rather than structures, so the table is simply an array of entries bracketed by linker-provided symbols.

The symbols that delimit the table are declared in `include/linux/init.h` and populated by the linker script fragment `INITCALLS` in `include/asm-generic/vmlinux.lds.h`: `__initcall_start`, `__initcall0_start` through `__initcall7_start`, and `__initcall_end`. The array `initcall_levels[]` in `init/main.c` collects the eight start markers plus the end marker into a single indexed table, and the parallel array `initcall_level_names[]` maps each index to a human-readable name: `pure`, `core`, `postcore`, `arch`, `subsys`, `fs`, `device`, and `late`. The early level, which precedes level zero, is delimited by `__initcall_start` and `__initcall0_start` and is run by `do_pre_smp_initcalls()`.

The sections are declared by macros in `include/linux/init.h`. The macro `early_initcall()` places a function in the early section, and `pure_initcall()`, `core_initcall()`, `postcore_initcall()`, `arch_initcall()`, `subsys_initcall()`, `fs_initcall()`, `device_initcall()`, and `late_initcall()` place functions in levels zero through seven respectively. Each has a `_sync` variant that appends a section identifier so that the function runs after all non-sync functions at the same level; this is how a subsystem waits for every peer at its level before continuing. The macro `console_initcall()` targets a separate pair of boundaries, `__con_initcall_start` and `__con_initcall_end`, and is consumed by `console_init()` rather than by the initcall loop. The macro `__initcall()` is an alias for `device_initcall()`.

The choice of level is best understood as a statement about dependencies. Level zero is for pure computations that need no other subsystem. Core and postcore levels are for infrastructure that everything else assumes, such as the earliest allocator and driver-model scaffolding. The arch level is for machine-specific setup that must precede generic subsystems. The subsys level is for a subsystem that drivers will register against. The filesystem level is for the VFS and its core filesystems, and the device level is for the great majority of drivers. The late level is for work that genuinely must see every driver initialized. A function placed too late produces a missing registration; a function placed too early produces a use of an uninitialized structure. The table in `initcall_level_names[]` exists to make these levels visible in debug output, which is the first thing to inspect when a registration appears to be missing.

One detail that surprises readers is that the level numbers in the macro names do not match the level numbers in the array indices by accident: `pure_initcall()` expands to level zero, `core_initcall()` to level one, and so on through `late_initcall()` at level seven. The `_sync` variants are not separate levels; they are distinguished by an identifier embedded in the section name, so the linker places them after the ordinary functions of the same level. This is why a level appears as a contiguous range with a simple start and end marker even though sync functions are interleaved at the end.

### 3.3.4 The boot configuration container

`setup_boot_config()` and `exit_boot_config()` in `init/main.c` bracket the portion of boot that can use the boot allocator. Between them, memory is managed by memblock, the early allocator whose public interface is declared in `include/linux/memblock.h`. When `exit_boot_config()` runs inside `kernel_init()`, the boot allocator's reserved regions are released and the ordinary page allocator takes over completely. This handoff is one of the least visible but most important transitions in boot: before it, large contiguous allocations are easy; after it, they are subject to the ordinary allocation rules described in Chapter 13, Physical memory management. The chapter mentions the boundary because several initialization calls are deliberately placed on one side or the other of it.

## 3.4 Two functions named startup_64()

### 3.4.1 The compressed-image entry point

The kernel image that a boot loader normally sees is a compressed payload wrapped in a small decompression stub. The 64-bit entry point of that stub is the label `startup_64()` at `arch/x86/boot/compressed/head_64.S:278`. The comment at that label calls the entry address an ABI: it is fixed at offset `0x200` in the image, and a loader may jump straight to it. The code at that point runs with long mode already active, with a stack not yet guaranteed, and with an identity mapping that the loader provided. It clears the direction flag, disables interrupts, sets up the data segments, and computes the physical address at which the decompressed kernel will be placed.

Because the image may be relocatable, the entry point derives its own runtime address from RIP-relative arithmetic and aligns the destination to a two-megabyte boundary. It then sets up a stack inside the decompression stub, installs a stage-one interrupt descriptor table with `load_stage1_idt()`, and reconciles the paging layout with `configure_5level_paging()`. It copies the compressed data to the top of its buffer so that decompression in place is safe, reloads the global descriptor table pointer to the relocated copy, and jumps to a relocated local label. That label clears the BSS, installs a stage-two descriptor table, calls `initialize_identity_maps()`, and finally calls `extract_kernel()` in `arch/x86/boot/compressed/misc.c`. That function returns the entry address of the decompressed kernel in RAX, and the assembly jumps to it with the `struct boot_params` pointer in RSI.

The compressed entry point is therefore a loader within the kernel. It does not initialize any general kernel subsystem. Its entire responsibility is to produce a running, uncompressed kernel image at a known physical address and to preserve the handoff structure across that transition. Errors at this stage are reported through the early console routines in `arch/x86/boot/compressed/misc.c`, which are deliberately independent of the ordinary printk machinery.

That independence is not incidental. The ordinary console requires a driver, a device, a lock class, and a printk buffer, none of which exists yet. The decompression stub therefore carries its own tiny output path, writing directly to a serial or framebuffer device that it probes itself. The heap used by the decompressor is a fixed region inside the stub, not a dynamically grown allocation, because there is no allocator. Every design decision at this stage follows from that single constraint: the code must be self-contained and must not call into anything that has not yet been brought up. The same constraint shapes the assembly entry that follows, which is why GS base is written directly with a model-specific register instead of going through the per-CPU helpers that later code uses.

A useful way to remember the boundary is that the compressed stub works with physical addresses for almost everything, while the uncompressed kernel works with virtual addresses as soon as it can. The transition happens in the few instructions around the load of CR3 in `arch/x86/kernel/head_64.S`. Before that load, every reference must be identity-mapped or RIP-relative; after it, the kernel's high-half mappings are available. The code is written so that the same source can be linked at different physical addresses, which is why RIP-relative arithmetic appears in places where an absolute address would be simpler.

### 3.4.2 The uncompressed kernel entry point

The second function named `startup_64()` is the label at `arch/x86/kernel/head_64.S:38`. This is the entry point of the uncompressed kernel proper, and it is reached either from the decompression stub just described or directly from a boot loader that can load an uncompressed image. It is important not to confuse this label with code in `arch/x86/kernel/head64.c`: that file defines the C functions that run after the assembly entry, not the entry label itself.

At this entry the CPU is in long mode, an identity mapping is installed, and RSI holds the physical address of `struct boot_params`. The code preserves that pointer in R15, sets up a temporary stack, and writes a zero GS base with `wrmsr` so that per-CPU references through GS are safe before the real per-CPU areas exist. It calls `startup_64_setup_gdt_idt()`, defined in `arch/x86/boot/startup/gdt_idt.c`, to establish a global descriptor table and interrupt descriptor table that the kernel controls, then switches to the kernel code segment with a far return. It sanitizes the CPU configuration with `verify_cpu()`, derives the physical-to-virtual offset by comparing the link-time and run-time addresses of a common label, and calls `__startup_64()` in `arch/x86/boot/startup/map_kernel.c` to fix up the kernel page tables for the actual load address. It loads the resulting top-level table into CR3 and jumps to the common startup code at its kernel virtual address.

The common startup code is shared with the secondary-CPU entry point labeled `secondary_startup_64` in the same file. Secondary CPUs arrive there from the trampoline with virtual addresses already active, which is why they can skip the page-table fixups that the boot CPU performs. It sets the remaining control registers, establishes the final stack, and passes the `struct boot_params` pointer as the first argument to an indirect call through `initial_code`. That data word is defined near the end of `arch/x86/kernel/head_64.S` and initialized to `x86_64_start_kernel`. The indirect call is the boundary between assembly and C on the boot path. The same indirect call is reused when a CPU is restarted after being taken offline, which is why `initial_code` is placed in a data section that survives boot memory reclamation.

### 3.4.3 The C side of early startup

The function `x86_64_start_kernel()` is defined in `arch/x86/kernel/head64.c`. It begins with a set of build-time assertions about the kernel image and module area mappings, then initializes the software shadow of CR4 with `cr4_init_shadow()`. It calls `reset_early_page_tables()` to remove the identity-map trampoline, selects the five-level address-space constants with `pgtable_l5_enabled()` when LA57 is active, clears the BSS with `clear_bss()`, and clears the top-level page table. Memory-encryption and early sanitizer setup follow; KASAN support is initialized by `kasan_early_init()` at this point, before any instrumentation could generate a page fault. The code then flushes global translation-lookaside entries left over from the trampoline, installs early exception handlers with `idt_setup_early_handler()`, copies the boot parameters into kernel memory with `copy_bootdata()`, loads early microcode with `load_ucode_bsp()`, and installs the kernel high mapping. Finally it calls `x86_64_start_reservations()`.

`x86_64_start_reservations()`, also in `arch/x86/kernel/head64.c`, verifies that the boot parameter block was copied, applies platform quirks with `x86_early_init_platform_quirks()`, handles a small number of subarchitectures, and then calls `start_kernel()`. That single call is the architecture/generic boundary. Everything below it is the common initialization sequence described in the next section.

The following diagram shows the two entry points and the path between them. It is deliberately detailed about the assembly handoffs because those are the parts that are easiest to misremember.

```mermaid
flowchart TD
    FW["Firmware / boot loader"] -->|"fills struct boot_params, RSI pointer"| STUB["Compressed stub entry<br/>startup_64() in arch/x86/boot/compressed/head_64.S"]
    STUB --> IDT1["load_stage1_idt(), configure_5level_paging()"]
    IDT1 --> EXTRACT["extract_kernel() in arch/x86/boot/compressed/misc.c"]
    EXTRACT -->|"returns kernel entry in RAX"| KENTRY["Kernel entry<br/>startup_64() in arch/x86/kernel/head_64.S"]
    KENTRY --> GDT["startup_64_setup_gdt_idt(), verify_cpu()"]
    GDT --> MAP["__startup_64() page-table fixups, load CR3"]
    MAP --> COMMON["common_startup_64, indirect call via initial_code"]
    COMMON --> CSTART["x86_64_start_kernel() in arch/x86/kernel/head64.c"]
    CSTART --> RESERV["x86_64_start_reservations()"]
    RESERV --> SK["start_kernel() in init/main.c"]
```

## 3.5 setup_arch(): the architecture-specific half of initialization

### 3.5.1 Position in the sequence

`start_kernel()` calls `setup_arch()` early, at `init/main.c:932`, after only a handful of preparatory steps: writing the stack sentinel, recording the boot CPU, initializing debug objects, recording the build ID, initializing cgroups early, disabling local interrupts, initializing boot CPU bookkeeping, and printing the kernel banner. Interrupts are still disabled at this point, and the ordinary page allocator does not yet exist. `setup_arch()` is therefore written entirely against the boot allocator and the fixed mappings inherited from the assembly entry.

The function is defined at `arch/x86/kernel/setup.c:880` and takes a pointer to a command-line buffer, which it fills from the loader-provided string. It performs several distinct jobs in a strict order: it copies the command line, installs the early exception traps, initializes the CPU identification data, installs the firmware memory map, reserves the regions the kernel occupies, parses early parameters, initializes the EFI subsystem when the firmware provided one, discovers the maximum physical address, initializes the direct mapping, and locates the initial RAM archive. Each job depends on earlier ones, and the comments in the source are explicit about the ordering constraints.

### 3.5.2 Memory map and reservations

The first substantial step is `early_reserve_memory()`, which marks the kernel text, data, initial RAM disk, and setup data as reserved before the remaining memory is added to memblock. Only then does `e820__memory_setup()` install the memory map from `struct boot_params`, and `parse_setup_data()` walk any additional setup data records the loader provided. Reversing those two steps would allow a later memblock allocation to land on memory the kernel is already using, which is why the source comment warns that everything needed from firmware must be reserved before other memory becomes fair game.

After the map is installed, `x86_configure_nx()` decides whether the no-execute feature can be used, and `parse_early_param()` processes command-line parameters that are marked early. The early parameters are the ones whose effects must be visible before the allocator is available, such as choosing the memory model or disabling a mitigation. The mechanism is shared with the generic code: the list of early parameters is built by `early_param()` macros and walked by `do_early_param()` in `init/main.c`. The x86-specific call simply makes sure those parameters are seen before the rest of `setup_arch()` depends on them.

The function then walks a long list of firmware- and platform-specific steps: EFI initialization, ACPI table checks, DMI setup, hypervisor detection, timestamp-counter initialization, ROM resource probing, and trimming of the conventional memory range. It computes `max_pfn` from the memory map and adjusts it for memory that is not cacheable. It then calls `kernel_randomize_memory()` to choose randomized bases for memory regions, and later `paging_init()` in `arch/x86/mm/init_64.c` to build the final kernel page tables. That final paging setup is where the temporary tables from the assembly entry are replaced by the permanent layout described in [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md).

### 3.5.3 The initramfs location

Near the end of `setup_arch()`, the initramfs region is reserved and translated into kernel virtual addresses. `early_reserve_initrd()` reads the physical address and size from the boot parameters and reserves them; `reserve_initrd()` decides whether the archive can be used through the direct mapping or must be relocated with `relocate_initrd()`. The result is stored in `initrd_start` and `initrd_end`, which are the variables consulted much later by `kernel_init()` when it decides whether to execute a program from the archive. The gate is `CONFIG_BLK_DEV_INITRD`, which is enabled in the reference build.

The relocation case is worth understanding because it explains a branch that otherwise looks arbitrary. The direct mapping covers physical memory with a linear virtual offset, but its extent depends on the chosen address-space layout. A loader is allowed to place the archive at a physical address that falls outside the range the direct mapping can represent, particularly when the kernel was loaded high. In that case `relocate_initrd()` allocates a new range within the directly mapped region and copies the archive there, then releases the original range. The copy is done with `copy_from_early_mem()` because the ordinary `memcpy()` interface cannot be trusted for arbitrary physical addresses at this stage. If the archive cannot be relocated, the kernel clears `initrd_start` and continues without it, which is why a malformed loader can produce a boot that reaches user space with no root filesystem and then panics at the end of the init search.

This completes the architecture-specific half. Control returns to `start_kernel()`, with a valid memory map, a final page table, a parsed command line, and a located initramfs archive. The generic half can now proceed using only interfaces that are common across architectures.

It is worth noting what `setup_arch()` does not do. It does not bring up the scheduler, the interrupt subsystem, or any driver, and it does not mount a root filesystem. Those belong to the generic half or to the initcall levels. Dividing the work this way keeps the architecture-specific file focused on the things that genuinely differ between machines: the layout of physical memory, the shape of the firmware-provided tables, the choice of address-space layout, and the location of the boot archive. A reader looking for the x86 implementation of a subsystem should start in `init/main.c` to find the call site and then follow the architecture hook, rather than assuming that everything machine-related lives in `arch/x86/kernel/setup.c`.

## 3.6 start_kernel(): the generic initialization sequence

### 3.6.1 Phase one: making the boot thread safe

The body of `start_kernel()` at `init/main.c:910` is best read as a sequence of phases. The first phase makes the boot thread safe. After `set_task_stack_end_magic()`, `smp_setup_processor_id()`, `debug_objects_early_init()`, and `init_vmlinux_build_id()`, the code calls `cgroup_init_early()` and then disables local interrupts, setting `early_boot_irqs_disabled` to true. Interrupts remain disabled for most of the next phase. The code calls `boot_cpu_init()`, `page_address_init()`, prints the banner, and then crosses into architecture setup with `setup_arch(&command_line)`.

Immediately after `setup_arch()`, the code initializes jump labels and static calls with `jump_label_init()` and `static_call_init()`, applies early LSM hooks with `early_security_init()`, and records the boot configuration with `setup_boot_config()`. It then copies and normalizes the command line with `setup_command_line()`, sizes the CPU id space, sets up per-CPU areas with `setup_per_cpu_areas()`, and runs the boot-CPU hooks with `smp_prepare_boot_cpu()`. Early NUMA node initialization and CPU-hotplug initialization follow.

### 3.6.2 Phase two: parsing parameters and early subsystems

The second phase parses the command line in two passes. `parse_early_param()` handles parameters marked early, and `parse_args()` walks the rest using `unknown_bootoption()` as the fallback. Anything after a double dash is passed to the first process by `set_init_arg()`, which is why `init=` and console arguments survive into user space. The early RNG initialization `random_init_early()` runs before the allocator, because later subsystems need randomness as soon as they allocate.

A cluster of early allocations follows. `setup_log_buf()` reserves the printk buffer, `vfs_caches_init_early()` prepares the VFS caches, `sort_main_extable()` sorts the exception table, `trap_init()` installs traps, `mm_core_init()` initializes core memory-management data, `maple_tree_init()` prepares the maple tree used by the range caches, and `poking_init()` prepares text-poking infrastructure. Tracing is initialized with `ftrace_init()` and `early_trace_init()` at the point where trace printks become usable. The scheduler is brought up with `sched_init()` before any interrupt source can fire, so that an interrupt arriving during later setup has somewhere to go.

The source comment above this cluster explains why it precedes allocator initialization: these calls use large boot-time allocations that must be carved out before the ordinary page allocator takes ownership of the remaining memory. That is also why the ordering between `setup_log_buf()` and the later `kmem_cache_init_late()` is fixed. A reader who wonders why some initialization is split into an "early" and a "late" half will find the answer in this constraint: the early half reserves or prepares, and the late half switches to the general-purpose mechanism. The pattern recurs in workqueues, RCU, and the memory subsystem, and recognizing it makes the long call list considerably easier to remember.

The rest of the phase establishes the concurrency and timing substrate: `radix_tree_init()`, `housekeeping_init()`, `workqueue_init_early()`, `rcu_init()`, `kvfree_rcu_init()`, `trace_init()`, `context_tracking_init()`, `early_irq_init()`, `init_IRQ()`, `tick_init()`, `rcu_init_nohz()`, `timers_init()`, `srcu_init()`, `hrtimers_init()`, `softirq_init()`, `timekeeping_init()`, and `time_init()`. The ordering inside this cluster is constrained: housekeeping must be set up before unbound workqueues are created, workqueues must exist before RCU callbacks can be offloaded, and timekeeping must be initialized before `random_init()` can use it. The `initcall_debug` option enables the initcall tracepoints at this stage with `initcall_debug_enable()`.

Two of these calls deserve emphasis because later chapters refer to them as time markers. `sched_init()` creates the runqueues and the initial scheduling classes while interrupts are still disabled; it is safe to do so because nothing can preempt the boot thread. `init_IRQ()` installs the interrupt descriptor table entries and the per-vector machinery before any device is allowed to raise an interrupt. Together they establish the two properties that make the rest of boot ordinary code: there is always something to schedule to, and there is always a handler for an interrupt. The full design of both subsystems is owned by later chapters, but the fact that they exist at this point is what permits `local_irq_enable()` a few lines later.

### 3.6.3 Phase three: interrupts, console, and full subsystems

The third phase ends the early-boot regime. `early_boot_irqs_disabled` is set to false and `local_irq_enable()` re-enables interrupts. `kmem_cache_init_late()` completes the slab allocator setup, and `console_init()` brings up the console drivers so that later messages are visible. The source comment warns that the console is initialized early, before PCI setup, and that console drivers must tolerate that. Lockdep is initialized with `lockdep_init()` and `locking_selftest()` runs with interrupts enabled because it deliberately tests lock inversion across hardirq and softirq contexts.

The placement of `local_irq_enable()` is a good example of a decision that looks simple but is not. Enabling interrupts earlier would allow a timer or device interrupt to arrive while the scheduler exists but the timekeeping subsystem does not, or while RCU has been initialized but has not been told that scheduling has started. Enabling them later would delay the console and would make a long stretch of boot invisible when something goes wrong. The chosen point is the earliest one at which the handlers can run safely, and the checks immediately around it — `WARN(!irqs_disabled(), ...)` just before, and the lockdep self-test just after — verify that the assumption held. A reader tracing a boot hang should note the last message before this point, because a failure on either side of it has a very different set of possible causes.

The next block initializes the remaining core services: per-CPU pagesets, NUMA policy, early ACPI with `acpi_early_init()`, delay calibration with `calibrate_delay()`, and CPU finalization with `arch_cpu_finalize_init()`. Then comes a long sequence of subsystem constructors: `pid_idr_init()`, `anon_vma_init()`, `thread_stack_cache_init()`, `cred_init()`, `fork_init()`, `proc_caches_init()`, `uts_ns_init()`, `time_ns_init()`, `key_init()`, `security_init()`, `dbg_late_init()`, `net_ns_init()`, `vfs_caches_init()`, `pagecache_init()`, `signals_init()`, `seq_file_init()`, `proc_root_init()`, `nsfs_init()`, `pidfs_init()`, `cpuset_init()`, `mem_cgroup_init()`, `cgroup_init()`, `taskstats_init_early()`, and `delayacct_init()`. Finally `acpi_subsystem_init()`, `arch_post_acpi_subsys_init()`, and `kcsan_init()` run, and `start_kernel()` calls `rest_init()`.

It is worth being explicit about what this list is and is not. These are calls in the boot sequence, not the definitions of the subsystems they initialize. The scheduler's data structures and policy belong to Chapter 5, Scheduling; the process structures belong to Chapter 4, Processes and threads; the VFS objects belong to Chapter 18, Virtual filesystem. This chapter names the calls because their position is part of the boot contract and because later chapters refer back to "initialized in `start_kernel()`" as a time marker. The detailed mechanism is deliberately left to the owning chapters.

The following diagram groups the phases so that the dependency order is visible.

```mermaid
flowchart TD
    A["Boot thread safe<br/>stack magic, cgroups, IRQ off"] --> B["setup_arch()<br/>memory map, paging, initramfs"]
    B --> C["Command line parsed<br/>early params, static keys, RNG"]
    C --> D["Early subsystems<br/>VFS caches, traps, scheduler, RCU, timers"]
    D --> E["IRQ on<br/>slab late, console, lockdep"]
    E --> F["Core services<br/>fork, VFS, namespaces, cgroups, signals"]
    F --> G["rest_init()"]
```

## 3.7 rest_init(), kernel_init(), and the first user process

### 3.7.1 Creating PID 1 and PID 2

`rest_init()` is defined at `init/main.c:711` and is called from `start_kernel()` at `init/main.c:1111`. It is marked `noinline` and `__noreturn` for concrete reasons documented in the source: an inlined version once allowed a race in which the boot thread's stack could be reclaimed before the thread reached the idle loop, and a noreturn declaration tells the compiler that the trailing code is unreachable. The function begins with `rcu_scheduler_starting()`, then creates the init thread with `user_mode_thread(kernel_init, NULL, CLONE_FS)`. Creating it first guarantees that it receives PID 1.

The init task is pinned to the boot CPU immediately, because task migration does not work until `sched_init_smp()` has run in the secondary-CPU phase. The code finds the task by PID with `find_task_by_pid_ns()`, sets the `PF_NO_SETAFFINITY` flag, and restricts it to the boot CPU with `set_cpus_allowed_ptr()`. Then `kernel_thread()` creates the kthread daemon running `kthreadd()`, and its PID is recorded in `kthreadd_task`. The order — init first, kthreadd second — is important: the init task will want to create kernel threads, and allowing it to run before kthreadd exists would fault.

With both threads present, `rest_init()` sets `system_state` to `SYSTEM_SCHEDULING`, completes `kthreadd_done` so that the init task can proceed, calls `schedule_preempt_disabled()` once so that the boot thread actually enters the scheduler, and then calls `cpu_startup_entry(CPUHP_ONLINE)`. That call never returns; the boot thread becomes the idle thread. The kernel now has three executable contexts: the idle thread on the boot CPU, PID 1 waiting to finish initialization, and PID 2 servicing thread creation requests.

> **Concept anchor (C2):** At the operating-system level a process is a protected address space together with one or more execution contexts; threads share that address space but each carries its own register set and stack, which is what makes them independently schedulable while remaining a single memory-protection domain. The kernel must therefore create execution contexts as tasks, group them into a thread group that shares address-space and signal state, give each its own stack and saved registers, and keep group membership stable as tasks come and go. The boot sequence here creates the first such contexts — the idle thread, PID 1, and PID 2 — using `user_mode_thread()` and `kernel_thread()`. The task and thread-group structures that make that grouping real are owned by [Chapter 4, Processes and threads](04-processes-and-threads.md); this chapter names the creation calls only as points in the boot timeline.

The fact that PID 1 is created with `user_mode_thread()` rather than `kernel_thread()` is easy to overlook but significant. A user-mode thread is created with a user-space return path in mind, which is what allows the later `kernel_execve()` to install a user address space and return into it as an ordinary process. If PID 1 were an ordinary kernel thread, the exec path would still work, but the initial state would not match the ABI that user space expects. The `CLONE_FS` flag shares the filesystem namespace with the boot thread, which is the correct initial state before any namespace manipulation has occurred. PID 2, by contrast, is a pure kernel thread and never becomes a user process; it exists only to serialize the creation of other kernel threads. The distinction survives for the entire life of the system and is why process listings always show the same two lowest PIDs.

### 3.7.2 kernel_init_freeable(): the SMP and driver phase

The init thread's entry point is `kernel_init()`, but it first waits on `kthreadd_done` and then calls `kernel_init_freeable()`. That helper is where the remaining boot work happens. It opens the full GFP mask, allows allocations on any node, records the cadence PID, and calls `smp_prepare_cpus()` with `setup_max_cpus`. It completes workqueue initialization with `workqueue_init()` and initializes memory internals with `init_mm_internals()`.

The pre-SMP initcalls run next through `do_pre_smp_initcalls()`, followed by `lockup_detector_init()`. Then `smp_init()` brings the secondary CPUs online and `sched_init_smp()` gives the scheduler its final topology. The topology-aware workqueue setup `workqueue_init_topology()`, asynchronous execution `async_init()`, parallel data initialization `padata_init()`, and late page-allocator initialization `page_alloc_init_late()` follow. With the CPUs up, `do_basic_setup()` runs the eight initcall levels, and `kunit_run_all_tests()` executes built-in unit tests.

The phase ends with the userspace handoff preparation. `wait_for_initramfs()` waits for any asynchronous initramfs unpacking to finish, and `console_on_rootfs()` opens `/dev/console` and dups it onto stdin, stdout, and stderr with `init_dup()`. The code then checks `ramdisk_execute_command` with `init_eaccess()`. If no accessible early-init program was named, it calls `prepare_namespace()` to mount the real root filesystem. The name is historical: this is where the kernel decides whether an initramfs supplies the root or a block device does. The filesystem details belong to Chapter 18, Virtual filesystem. Finally `integrity_load_keys()` loads keys for signature verification.

The decision encoded by `ramdisk_execute_command` is worth stating plainly because it is the bridge between the initramfs located in `setup_arch()` and the program executed at the end of `kernel_init()`. A boot command line containing `rdinit=` sets this variable, and the kernel looks for that program inside the initial archive before it tries to mount any real root. If the program is absent or inaccessible, the variable is cleared and the ordinary root mount proceeds. This is why an initramfs can either replace the root filesystem entirely or act as a short-lived staging area that loads drivers and then mounts a block device. Both behaviors use the same code path; the difference is whether the named program exists and whether it eventually calls into the mounted root.

### 3.7.3 Returning from kernel_init and freeing boot memory

After `kernel_init_freeable()` returns, `kernel_init()` calls `async_synchronize_full()` so that no asynchronous init code is still running. It sets `system_state` to `SYSTEM_FREEING_INITMEM`, frees the boot-time memory with `free_initmem()`, and makes kernel memory read-only with `mark_readonly()`. It then calls `pti_finalize()` to update the user page tables after the kernel mappings have been fixed, sets `system_state` to `SYSTEM_RUNNING`, ends the in-kernel RCU boot phase with `rcu_end_inkernel_boot()`, and applies any sysctl arguments from the command line with `do_sysctl_args()`.

> **Concept anchor (C1):** At the operating-system level, privilege separates user execution from kernel execution, and the system-call boundary is the single controlled crossing at which a user request can be validated before it touches privileged state. The kernel must implement that separation in its page tables and entry paths: user mappings must not expose kernel state, the transition must enter through one checked gate, and the return to user mode must restore a well-defined user context. In the boot path this becomes concrete when `pti_finalize()` fixes the user page tables after the kernel mappings are made read-only and PID 1 finally enters user space through `kernel_execve()`. The entry assembly, the syscall table, seccomp, and the vDSO that define that crossing are owned by [Chapter 6, System calls and entry](06-system-calls-and-entry.md); this chapter marks only where boot hands user space its initial state.

At this point the kernel is fully running and the only remaining task is to start user space. `kernel_init()` has a fixed search order. First, if `ramdisk_execute_command` is set, it calls `run_init_process()` on that path; this is the `rdinit=` case. Second, if `execute_command` is set, it calls `run_init_process()` on it and panics if that fails; this is the `init=` case, and its failure is fatal by design because the user explicitly requested it. Third, if `CONFIG_DEFAULT_INIT` is nonempty, that path is tried. Fourth, a fallback list is tried in order: `/sbin/init`, `/etc/init`, `/bin/init`, and `/bin/sh`. If none of them can be executed, `kernel_init()` panics with the message "No working init found" and points the reader at `Documentation/admin-guide/init.rst`.

`run_init_process()` is a thin wrapper: it sets `argv_init[0]` to the chosen filename, logs the arguments and environment, and calls `kernel_execve()`. `try_to_run_init_process()` adds error reporting that distinguishes "not found" from "found but could not execute." A successful `kernel_execve()` replaces the init thread's address space and never returns, so PID 1 becomes the first user-space process without a fork. This is the precise meaning of "the first userspace process" in this chapter: it is the same task that was created in `rest_init()`, transformed by exec.

The difference between a failure in the `init=` case and a failure in the fallback list is deliberate. An explicit `init=` is a request, so the kernel panics rather than silently trying something else; a fallback is a guess, so the kernel keeps guessing until the list is exhausted. Within the list, a distinction is drawn between a file that does not exist and a file that exists but cannot be executed, with the latter producing an error message naming the file and the errno. That distinction is often the fastest way to diagnose a boot that reaches user space and then stops: a missing dynamic loader or a wrong architecture binary shows up here as a specific error, not as a generic "No working init found" panic. The final panic message points to `Documentation/admin-guide/init.rst`, which is the official guide for recovery through boot parameters.

### 3.7.4 The end-to-end sequence

The required sequence diagram below ties the whole path together, from the firmware handoff to the first user-space program. It combines the assembly, architecture-specific, and generic phases into one timeline so that the transfer of control is unambiguous.

```mermaid
sequenceDiagram
    participant F as Firmware / boot loader
    participant CS as Compressed startup_64()
    participant EK as extract_kernel()
    participant KS as Kernel startup_64()
    participant H as x86_64_start_kernel()
    participant S as start_kernel()
    participant R as rest_init()
    participant I as kernel_init()
    participant U as First user-space process

    F->>CS: Jump to 64-bit entry with struct boot_params in RSI
    CS->>CS: Set up GDT/IDT, resolve paging layout, relocate
    CS->>EK: Decompress image
    EK-->>CS: Return decompressed kernel entry
    CS->>KS: Jump to uncompressed startup_64()
    KS->>KS: Fix up page tables, load CR3, switch to C
    KS->>H: Indirect call via initial_code
    H->>H: Reset early tables, copy boot data, load microcode
    H->>S: x86_64_start_reservations() calls start_kernel()
    S->>S: setup_arch(), parse args, init scheduler, RCU, timers
    S->>S: Re-enable interrupts, init console and core services
    S->>R: rest_init()
    R->>I: user_mode_thread(kernel_init) becomes PID 1
    R->>R: kernel_thread(kthreadd) becomes PID 2
    R->>R: Boot thread becomes idle via cpu_startup_entry()
    I->>I: kernel_init_freeable(): SMP, initcalls, root mount
    I->>I: free_initmem(), mark_readonly(), pti_finalize()
    I->>U: kernel_execve() of initramfs init, init=, or fallback
```

## 3.8 Initcall levels and ordering

### 3.8.1 How a function becomes an initcall

A subsystem marks an initialization function with one of the macros in `include/linux/init.h`. The macro expands to a static function pointer placed in a named linker section, together with a build-time type check that the function really has the `initcall_t` signature. The section name encodes the level, so the linker can collect all functions of a level into a contiguous range. No registration call is needed at run time: the table is built by the linker and read directly by `init/main.c`.

This design has two useful properties. First, the order of functions within a level is the order in which the linker sees their sections, which is essentially link order; a subsystem that needs deterministic ordering within a level must use the `_sync` variants or split its work across levels. Second, the code for an initcall function can be discarded after boot, because the sections are placed in the init memory regions that `free_initmem()` releases. The `fs_initcall()` macro is appropriate for a filesystem, `device_initcall()` for a driver, and `subsys_initcall()` for a subsystem that other drivers depend on. Choosing the wrong level produces boot-order bugs that are hard to diagnose, which is why the names exist.

### 3.8.2 The two loops

Initcalls are run in two loops. The early loop is `do_pre_smp_initcalls()` in `init/main.c`, which walks from `__initcall_start` to `__initcall0_start` and is called from `kernel_init_freeable()` before secondary CPUs come online. The main loop is `do_initcalls()`, called from `do_basic_setup()` after SMP is up. `do_initcalls()` iterates over the eight levels using `initcall_levels[]`, copying the saved command line into a scratch buffer for each level and calling `do_initcall_level()`.

`do_initcall_level()` has two jobs. It first calls `parse_args()` with the level name as the description and `ignore_unknown_bootoption()` as the fallback, so that boot parameters are matched against the parameters registered by functions at that level. Then it walks the entries from `initcall_levels[level]` to `initcall_levels[level + 1]` and calls `do_one_initcall()` on each. Per-level parsing is why a parameter registered by a late initcall is not visible to an early one, and why the command line is copied afresh for every level.

`do_one_initcall()` is the actual invoker. It consults the blacklist built by `initcall_blacklist()` when `CONFIG_KALLSYMS` is available, fires the `initcall_start` and `initcall_finish` tracepoints, calls the function, and then checks that the function did not leave preemption disabled or interrupts disabled. If it did, the helper repairs the state and issues a warning naming the offending function. This repair is a defensive measure: a driver that forgets to restore interrupt state would otherwise corrupt every later initcall. The function also adds latent entropy, which is why it is the single choke point for all initcalls.

The state check is a small piece of code with an outsized diagnostic value. It records the preemption count on entry, calls the initcall, and compares the count on return. A mismatch means the function took a lock or disabled preemption without undoing it, and the helper both resets the count and prints the function name. The same check looks for interrupts left disabled and re-enables them. Because every initcall passes through this one function, a single broken driver is named immediately rather than causing a mysterious failure several levels later. When reading a boot log, a warning of the form "initcall ... returned with ..." should be treated as a real bug in that function, not as noise.

### 3.8.3 Observability and blacklisting

The `initcall_debug` boot parameter enables `initcall_debug_enable()`, which registers callbacks that print each function name, its return value, and its duration. The same information is available through the `initcall_start`, `initcall_finish`, and `initcall_level` tracepoints, whose callbacks are `trace_initcall_start_cb()`, `trace_initcall_finish_cb()`, and `trace_initcall_level_cb()`. These are the standard tools for diagnosing a boot that hangs or takes too long at a particular level, and they are preferred over adding printks to the initcall loop.

Reading the output requires knowing what a level boundary means. A long gap inside one level points to a specific driver or subsystem function, while a gap between level messages points to work done outside the loop, such as the `do_pre_smp_initcalls()` phase or the SMP bring-up that precedes `do_basic_setup()`. A function that returns a nonzero value is not necessarily fatal — the loop does not stop on an error — but the return value is printed precisely because a silent failure at this stage is otherwise invisible. The level name printed by `do_trace_initcall_level()` matches the strings in `initcall_level_names[]`, so the debug output can be mapped directly back to the macros in `include/linux/init.h`.

The `initcall_blacklist=` parameter accepts a comma-separated list of function names and records them in a list of `struct blacklist_entry` objects. `initcall_blacklisted()` resolves each initcall's name through the kernel symbol table and compares it against the list. Without `CONFIG_KALLSYMS`, the parameter is accepted but warns that it does nothing. The blacklist is a debugging and recovery aid, not a configuration interface; production systems should fix the driver instead.

The diagram below shows how the levels are collected and invoked.

```mermaid
flowchart LR
    subgraph Link["Linker sections built by include/linux/init.h"]
        E["early_initcall()"]
        P["pure_initcall() -> level 0"]
        C["core_initcall() -> level 1"]
        PC["postcore_initcall() -> level 2"]
        A["arch_initcall() -> level 3"]
        SU["subsys_initcall() -> level 4"]
        FS["fs_initcall() -> level 5"]
        D["device_initcall() -> level 6"]
        L["late_initcall() -> level 7"]
    end
    E --> PRE["do_pre_smp_initcalls() before SMP"]
    P --> LOOP["do_initcalls() after SMP"]
    C --> LOOP
    PC --> LOOP
    A --> LOOP
    SU --> LOOP
    FS --> LOOP
    D --> LOOP
    L --> LOOP
    LOOP-->|"do_one_initcall() per entry"| FIX["State check and tracepoints"]
```

## 3.9 Interactions with other subsystems

The boot path establishes the environment in which every other subsystem runs, but it does not own those subsystems. The relationships are best expressed as links to the owning chapters and to the hardware foundation this chapter consumes.

- [Chapter 1, Architecture overview](01-architecture-overview.md) supplies the source-tree vocabulary and the configuration baseline, including the rule that the source tree defines capability while the defconfig defines only the default build.
- [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md) supplies the paging vocabulary used by `configure_5level_paging()`, `__startup_64()`, and `paging_init()`, as well as the descriptor-table and control-register model that the assembly entry relies on.

The canonical names introduced here are deliberately reused rather than redefined. When a later chapter refers to `start_kernel()`, it means the function at `init/main.c:910`. When it refers to an initcall level, it means one of the eight levels in `initcall_levels[]`. When it refers to "boot memory," it means the region managed by memblock between `setup_boot_config()` and `exit_boot_config()`. Later chapters own the mechanisms initialized at these points: process creation, scheduling, system-call entry, interrupts, memory management, filesystems, and drivers. They link back to this chapter for the ordering, and this chapter does not duplicate their descriptions.

One practical consequence of that ownership rule is that this chapter does not explain how the scheduler decides what to run, how the VFS resolves a pathname, or how a block device produces the root filesystem. Those are substantial topics with their own chapters. What this chapter does provide is the timeline: the exact point at which each of those subsystems is brought up, the state of interrupts and memory at that point, and the calls that a reader can search for to find the code. That timeline is the interface this chapter offers to the rest of the book.

## 3.10 Then and now

> **Then and now:** Boot descriptions written for the 2.6 era usually began in 32-bit protected mode with PAE paging and an i386-oriented startup path, and they treated the initial RAM disk as a block device that had to be mounted before the real root could be found. Linux 6.18 on x86-64 enters through a 64-bit entry point with a four- or five-level table, uses an initramfs archive that is unpacked into a tmpfs-backed root, and reaches user space through `kernel_execve()` from PID 1. The old 32-bit entry material and the i386 execution environment are out of scope for this book; they appear here only to mark the boundary. The boot protocol itself remains the stable interface, and its current version is documented in `Documentation/arch/x86/boot.rst`.

## 3.11 Configuration labels

The config-dependent features mentioned in this chapter are labeled below with their exact symbols and their state in the reference build defined by `arch/x86/configs/x86_64_defconfig`.

- The EFI boot stub uses `CONFIG_EFI_STUB`, `CONFIG_EFI`, and `CONFIG_EFI_MIXED`, all of which are `=y` in the reference build. They are enabled in `arch/x86/configs/x86_64_defconfig`.
- Initial RAM disk and initramfs support uses `CONFIG_BLK_DEV_INITRD`, which is `=y` in the reference build.
- The default init path uses `CONFIG_DEFAULT_INIT`, a string option whose Kconfig default is empty and which is absent from `arch/x86/configs/x86_64_defconfig`; the reference build therefore falls back to the fixed search list.
- Kernel relocation support uses `CONFIG_RELOCATABLE`, which is `default y` in `arch/x86/Kconfig` and therefore enabled in the reference build even without an explicit defconfig line.
- Symmetric multiprocessing during boot uses `CONFIG_SMP`, which is `=y` in the reference build. The preemption model is `CONFIG_PREEMPT_VOLUNTARY=y`; `CONFIG_PREEMPT_RT` is absent from the reference build and not set.
- Early memory sanitization uses KASAN, selected by `CONFIG_KASAN`, which is absent from `arch/x86/configs/x86_64_defconfig` and not set in the reference build. The call to `kasan_early_init()` is present in the source because the tree can express the feature.
- Memory encryption during early boot uses `CONFIG_AMD_MEM_ENCRYPT`, which is absent from the reference build and not set. The corresponding calls in the assembly entry are compiled out in the default configuration.
- Built-in kernel command-line support uses `CONFIG_CMDLINE_BOOL`, which is absent from the reference build and not set; the loader-provided command line is used instead.
- Module support uses `CONFIG_MODULES`, which is `=y` in the reference build. Module loading itself is owned by a later chapter.
- Initcall blacklisting uses `CONFIG_KALLSYMS`, which is `=y` in the reference build: `CONFIG_KALLSYMS_ALL=y` at `arch/x86/configs/x86_64_defconfig:28` depends on it, and `config KALLSYMS` defaults to `y` in `init/Kconfig`.

As in earlier chapters, the source tree defines capability and the defconfig defines only the default build. A feature that is absent from the defconfig is still part of the kernel and may be enabled in a different configuration; the labels above describe the reference build, not the limits of the code.

## 3.12 Further reading

The official documentation in the source tree provides more detail on the topics introduced here:

- `Documentation/arch/x86/boot.rst` — the x86 boot protocol, the setup header, and the fields of the boot parameter block.
- `Documentation/arch/x86/x86_64/5level-paging.rst` — the five-level layout selected during decompression.
- `Documentation/arch/x86/x86_64/mm.rst` — the address-space layout established by `paging_init()`.
- `Documentation/admin-guide/init.rst` — the search order for the first user-space process and recovery options.
- `Documentation/admin-guide/kernel-parameters.rst` — the boot parameters parsed at the various initcall levels.

The corresponding source files are `init/main.c` for the generic sequence, `arch/x86/kernel/head64.c` and `arch/x86/kernel/head_64.S` for the C and assembly entry, `arch/x86/boot/compressed/head_64.S` and `arch/x86/boot/compressed/misc.c` for decompression, `arch/x86/kernel/setup.c` for architecture setup, and `include/linux/init.h` for the initcall macros. Reading those files alongside this chapter should make the entire path from firmware handoff to the first user-space process traceable without guesswork. When a later chapter mentions a point in boot, the place to locate it is the call site in `init/main.c` or `setup_arch()`, and the place to understand why it is there is the dependency order described in sections 3.6 through 3.8.
