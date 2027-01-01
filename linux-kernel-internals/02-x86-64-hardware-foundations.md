# Chapter 2: x86-64 hardware foundations

This chapter describes the long-mode execution environment, address-translation hierarchy, translation-lookaside behavior, memory typing, exception delivery, and system-call entry machinery that Linux 7.4 uses on x86-64 and that later chapters build upon. This chapter implements its own material and consumes C1 via [Chapter 6, System calls and entry](06-system-calls-and-entry.md), C4 via [Chapter 15, Process address space](15-process-address-space.md), and C5 via [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md).

Validated against: Linux 7.4 (x86_64)

## 2.1 Privilege rings and the hardware contract

Kernel code is not written against an abstract machine. It is written against a specific contract that the processor advertises: which registers exist, how a linear address becomes a physical address, what happens when an instruction faults, and how control crosses from unprivileged to privileged execution. Chapter 1 established the vocabulary for the kernel's source tree and the configuration baseline. This chapter establishes the hardware vocabulary that the rest of the book assumes.

The reason to study this layer before subsystems is that the same handful of mechanisms recurs everywhere. The scheduler switches address spaces by rewriting a control register. The page allocator hands out physical pages that the paging hardware maps through a fixed hierarchy. The file-system page cache stores data in pages that are ultimately described by page-table entries with memory-type bits. Signals and system calls both rely on a precisely defined transition between user and kernel execution. Interrupt handling, tracing, security hardening, and virtualization all manipulate the same descriptor tables, model-specific registers, and translation caches.

Understanding the hardware contract once lets those later chapters focus on policy rather than re-deriving the machine model. The goal here is therefore not to describe every x86-64 feature, but to describe the subset that the kernel actually touches, with the real names of the structures, functions, and registers involved. Every claim in this chapter is anchored in the upstream Linux 7.4 source tree; the reference configuration is `arch/x86/configs/x86_64_defconfig`, and the source tree, not the defconfig, defines the set of capabilities the kernel can express.

Two reading habits will make the rest of the book easier. The first is to treat a function name as a precise address: when this chapter says `entry_SYSCALL_64()`, it means the specific assembly symbol in `arch/x86/entry/entry_64.S`, not a generic idea of "the syscall entry." The second is to distinguish a hardware fact from a kernel policy. The fact that a page fault places an address in CR2 is fixed by the processor; the decision to allocate a page in response is a kernel choice made in Chapter 15. Confusing the two leads to explanations that are either too vague to be checkable or too tied to one code path to be general. This chapter consistently states the hardware side and points forward to the owners of the policy side.

> **Concept anchor (C4):** At the operating-system level, virtual memory gives each address space an authoritative description of which virtual intervals are valid and what each one means; hardware address translation is only a lazily repaired projection of that description, so a valid address need not yet have a present page-table entry. The kernel must therefore maintain the authoritative interval map in software, install translation entries on demand when the hardware reports a missing one, and keep the two representations consistent as mappings change. The x86-64 page-table hierarchy and translation-lookaside behavior described here are the hardware half of that contract; the software description, the fault path that repairs it, and the policy that decides which frames back an interval are owned by [Chapter 15, Process address space](15-process-address-space.md). This chapter states only what the machine guarantees about the walk and the caches.

A note on scope discipline is warranted at the outset. The book covers only long mode, the 64-bit execution environment in which a 7.4 x86-64 kernel runs. The tree still contains source files that support other execution environments, but those paths are outside this book's subject, and this chapter will not walk through them. Where a modern mechanism replaced an older one, a short labeled note records the contrast; otherwise the older material is simply absent. The single most important structural fact to carry forward is that address translation in this environment uses either four or five levels, and that both the kernel's software page-table walk and the hardware page-table walker agree on that hierarchy at run time.

**Hardware context: privilege levels.** The distinction between user and kernel execution is a property of the processor before it is a property of any kernel data structure. x86-64 defines four privilege rings numbered 0 through 3, with ring 0 the most privileged and ring 3 the least; a 7.4 long-mode kernel runs at ring 0 and user programs run at ring 3. The current privilege level (CPL) is encoded in the low two bits of the code-segment selector held in CS. That is why `arch/x86/include/asm/segment.h` defines `__KERNEL_CS` as `GDT_ENTRY_KERNEL_CS * 8` (low bits `00`, requesting ring 0) and `__USER_CS` as `GDT_ENTRY_DEFAULT_USER_CS * 8 + 3` (low bits `11`, requesting ring 3). Section 2.2.3 explains that segment bases and limits are ignored for ordinary data references in long mode; the privilege bits in CS are not vestigial, because the processor consults them on control transfers and privileged operations.

The first half of isolation is therefore enforced by descriptor checks. Every GDT segment descriptor (`struct desc_struct` in `arch/x86/include/asm/desc_defs.h`) and every IDT gate (`struct idt_bits` inside `gate_desc`) carries a descriptor privilege level (DPL). On a far control transfer or an event delivered through the IDT, the CPU compares the CPL with the DPL of the target descriptor and gate; if the transition is not permitted, the processor raises a general-protection fault instead of transferring control. `arch/x86/kernel/idt.c` shows the practical split: the `INTG` and `ISTG` macros build interrupt gates with `DPL0`, so user software cannot deliberately invoke those vectors, while `SYSG` builds `DPL3` gates such as `X86_TRAP_BP` (`asm_exc_int3`) in `early_idts` and `X86_TRAP_OF` (`asm_exc_overflow`) in `def_idts`, which user software is allowed to invoke deliberately. Section 2.9.1 describes the table layout and section 2.9.3 describes how FRED replaces the legacy gate checks with stack-level and entry-point controls.

The second half of isolation lives in the page tables. A present page-table entry that is accessible to user mode must carry `_PAGE_USER`, defined in `arch/x86/include/asm/pgtable_types.h`; the hardware page walker tests that user/supervisor bit on every access and denies a ring-3 access to an entry that lacks it, independently of read/write and no-execute checks. The kernel's mappings in the upper half of the canonical address space are installed without `_PAGE_USER` (except the deliberately user-readable vsyscall page when booted with `vsyscall=emulate`, mapped with `PAGE_KERNEL_VVAR` in `arch/x86/entry/vsyscall/vsyscall_64.c` (lines 392-395) and given user bits on the covering entries by `set_vsyscall_pgtable_user_bits()` at lines 365-380, since `__PAGE_KERNEL_VVAR` includes `_USR` = `_PAGE_USER`), so a user program cannot read the kernel's code, its page tables, or its per-CPU state even if it knows their virtual addresses, and cannot reach memory-mapped device registers. Segment and gate DPL checks govern *transfer of control*; `_PAGE_USER` governs *access to data*. Both must hold for isolation to work: a user program that could load a ring-0 selector would bypass the page bit, and a kernel mapping marked user-accessible would be readable from ring 3 even without a privilege transition.

Because ring 3 has no instruction that simply reloads CS with `__KERNEL_CS`, a program can reach ring 0 only through a hardware-defined crossing. Two families matter here. The `syscall` instruction transfers control to the address in `MSR_LSTAR` (defined in `arch/x86/include/asm/msr-index.h`), which `idt_syscall_init()` in `arch/x86/kernel/cpu/common.c` (lines 2270-2272) programs with `entry_SYSCALL_64` via `wrmsrq()`, called from `syscall_init()` at lines 2306-2321 when FRED is not active; `MSR_STAR` supplies the kernel code selector used on that transition. The other family is the IDT gate taken for an exception or hardware interrupt whose DPL permits delivery from the current CPL. On entry through such a gate the CPU loads the handler's code selector and obtains the new stack pointer from the task-state segment described in section 2.3.2. For `syscall` the processor does not switch stacks itself, so the entry symbol in `arch/x86/entry/entry_64.S` establishes the kernel stack before calling into C. In both cases the code selector now names a ring-0 descriptor, privileged instructions become legal, and the kernel half of the address space becomes accessible without changing CR3. A privileged return instruction (`sysret`, `iretq`, or `eret` under FRED) restores the user selector and CPL 3 on the way out, so the hardware checks re-engage.

This section states only what the machine enforces. Which requests may cross the boundary, how their arguments and results are handled, and what policy checks apply at the crossing are owned by the C1 owner, [Chapter 6, System calls and entry](06-system-calls-and-entry.md), and are deliberately not derived here.

## 2.2 The long-mode machine model

### 2.2.1 Registers and the execution environment

Long mode presents sixteen general-purpose registers, each 64 bits wide: RAX, RBX, RCX, RDX, RSI, RDI, RBP, RSP, and R8 through R15. The kernel's `struct pt_regs` in `arch/x86/include/asm/ptrace.h` mirrors the machine state that is saved on entry. Its fields are named after the hardware registers — `r15`, `r14`, `r13`, `r12`, `bp`, `bx`, `r11`, `r10`, `r9`, `r8`, `ax`, `cx`, `dx`, `si`, `di`, and `orig_ax` — followed by the return frame `ip`, `cs`, `flags`, `sp`, and `ss`. The field `orig_ax` deserves special attention: on a system-call entry it holds the system-call number, on a trap or exception it holds the error code the CPU pushed, and on a device interrupt it holds the interrupt vector. The comments in that header also document that a FRED stack frame begins at `orig_ax` and always carries an error code, which is a useful reminder that the same register frame serves several entry paths.

The instruction pointer and stack pointer are RIP and RSP. Control registers hold global machine state: CR0, CR2, CR3, CR4, and CR8. CR2 receives the linear address that caused the most recent page fault, which is why `do_early_exception()` in `arch/x86/kernel/head64.c` calls `native_read_cr2()` when it sees a page-fault trap during early boot. CR3 holds the physical address of the top-level page table together with caching and context bits. CR4 holds feature enables such as page-size extension, global pages, process-context identifiers, and the extended enable bit used by newer entry mechanisms. The kernel maintains a software shadow of CR4 because the register is not directly readable in all contexts; `cr4_init_shadow()` in `arch/x86/kernel/head64.c` establishes that shadow during early setup.

Model-specific registers, or MSRs, configure features that are not part of the architectural register set. The file `arch/x86/include/asm/msr-index.h` defines the symbolic names used throughout the kernel. The FS and GS base addresses live in `MSR_FS_BASE`, `MSR_GS_BASE`, and `MSR_KERNEL_GS_BASE`; the system-call entry point lives in `MSR_LSTAR`, with `MSR_STAR` and `MSR_SYSCALL_MASK` supplying the segment selectors and flag mask. The FRED configuration registers are named `MSR_IA32_FRED_RSP0` through `MSR_IA32_FRED_RSP3`, plus `MSR_IA32_FRED_STKLVLS` and `MSR_IA32_FRED_CONFIG`. Writing these MSRs is how the kernel tells the CPU where to find its stacks and entry point; `wrmsrq()` is the 64-bit accessor used in the boot and CPU bring-up paths. Older trees also provided a `wrmsrl` compatibility macro as an alias for `wrmsrq()`, but 7.4 drops that alias, so current code writes the 64-bit MSR value through `wrmsrq()` directly.

### 2.2.2 Canonical addresses

Long mode does not allow software to use the full 64-bit linear address space. The architecture requires canonical addresses: the high bits of a linear address must be a sign extension of the highest implemented bit. With the 48-bit variant, addresses in the range `0x0000_0000_0000_0000` through `0x0000_7fff_ffff_ffff` and `0xffff_8000_0000_0000` through `0xffff_ffff_ffff_ffff` are canonical; the hole between them is non-canonical and referencing it raises a general-protection fault. With the 57-bit variant, bits 63 through 57 must match bit 56, so the lower canonical half extends to `0x00ff_ffff_ffff_ffff` and the upper half begins at `0xff00_0000_0000_0000`; the non-canonical hole is correspondingly narrower.

The kernel's address-space constants are defined in `arch/x86/include/asm/page_64_types.h` and `arch/x86/include/asm/pgtable_64_types.h`. `__PAGE_OFFSET` maps to the run-time variable `page_offset_base`, whose initial value is `__PAGE_OFFSET_BASE_L4` and which is raised to `__PAGE_OFFSET_BASE_L5` when five-level paging is active. `__START_KERNEL_map` is the fixed mapping of the kernel image. `TASK_SIZE_MAX` is defined as `task_size_max()`, so the user-address limit depends on the active paging mode. `CPU_ENTRY_AREA_BASE` is derived from a top-level index in `arch/x86/include/asm/pgtable_64_types.h`, and the vsyscall page is placed at `VSYSCALL_ADDR`. These constants are not arbitrary: they are chosen so that user and kernel halves are separated by a canonical hole, so that the kernel can live in the upper half, and so that per-CPU data can be reached through a fixed mapping.

Two practical consequences follow. First, any address that software constructs must be checked for canonicality before it is dereferenced, because a non-canonical address faults before any page-table lookup occurs. Second, the choice between the 48-bit and 57-bit layouts changes the numeric values of many constants, which is why so many of them are variables initialized during decompression rather than compile-time literals. The file `arch/x86/kernel/head64.c` shows this directly: `page_offset_base`, `vmalloc_base`, and `vmemmap_base` all start with their four-level values and are overwritten with five-level values when `pgtable_l5_enabled()` reports that LA57 is active.

The layout that results is worth sketching because later chapters refer to its regions by name. The following diagram shows the major ranges in the four-level layout, not to scale.

```mermaid
flowchart TB
    Z["Address 0"] --> U["User range: grows upward from low addresses"]
    U --> H["Non-canonical hole: references fault"]
    H --> K["kernel image at __START_KERNEL_map"]
    K --> D["Direct map at __PAGE_OFFSET via page_offset_base"]
    D --> V["vmalloc area at vmalloc_base"]
    V --> F["fixmap and CPU_ENTRY_AREA near the top"]
```

The user range is bounded by `TASK_SIZE_MAX`, so an address above that limit is rejected as a user pointer even though it is canonical. The kernel image is mapped at `__START_KERNEL_map` with large pages established during boot, and the direct map at `__PAGE_OFFSET` gives a linear relationship between physical and virtual addresses for all of memory; this is what makes `__pa()` and `__va()` simple offsets. The vmalloc area and fixmap occupy the upper regions, with the per-CPU entry area near the top so that it can be reached through a fixed top-level index. The guard hole and LDT area described in `arch/x86/include/asm/pgtable_64_types.h` are reserve ranges that keep the layout from colliding with the non-canonical boundary. When LA57 is active, the same regions reappear at higher addresses, and the extra level supplies the additional index bits needed to reach them; the relative ordering is unchanged, which is why most kernel code is insensitive to the choice.

### 2.2.3 Segmentation in long mode: vestigial except FS/GS base

A point that surprises readers coming from older material is how little segmentation remains in long mode. The segment registers still exist — CS, DS, ES, FS, GS, and SS — but in 64-bit mode the processor ignores the base and limit of CS, DS, ES, and SS for ordinary memory references. Flat linear addressing is the rule: a linear address is what the instruction encodes, not a segment base plus an offset. The descriptor tables still have to be set up because the architecture requires valid selectors for exception handling and task state, but the segmentation unit is not a general address-translation mechanism in this mode.

The exception is FS and GS. Their base addresses are meaningful and are added to the effective address of instructions that use those segment overrides. The kernel exploits this. The per-CPU area is reached through GS base in kernel context, and user-space thread-local storage is reached through FS base (or GS base, depending on ABI convention). The MSRs `MSR_GS_BASE` and `MSR_KERNEL_GS_BASE` form a pair: the first holds the user-visible base and the second holds the kernel base, and the `swapgs` instruction exchanges them on entry and exit. The file `arch/x86/include/asm/fsgsbase.h` provides `rdgsbase()` and `wrgsbase()` for CPUs that support the RDGSBASE and WRGSBASE instructions, while `loadsegment()` in the descriptor code writes a selector. In `arch/x86/kernel/process_64.c`, `start_thread_common()` loads `fs` with `0` and loads `__USER_DS` first only on CPUs with `X86_BUG_NULL_SEG`, where loading zero would not clear the base (`arch/x86/kernel/process_64.c:536-544`), showing that selector validity still matters even though the base is handled through MSRs.

It is worth stating precisely: segmentation in long mode is vestigial except for the FS/GS base mechanism. All practical address translation is performed by the paging unit described next. Any discussion of segment limits as a protection mechanism belongs to a different execution environment and is not part of this book.

### 2.2.4 How the kernel discovers hardware features

The kernel cannot assume that every processor implements every feature described above. Feature discovery is therefore a hardware-foundation topic in its own right. The CPUID instruction is the primary source of truth, and the kernel copies the CPUID leaves into a per-CPU capability bitmap at boot. The constants naming individual capabilities are defined in `arch/x86/include/asm/cpufeatures.h`, including `X86_FEATURE_LA57` for five-level paging, `X86_FEATURE_PCID` and `X86_FEATURE_INVPCID` for tagged translation, `X86_FEATURE_FSGSBASE` for the RDGSBASE and WRGSBASE instructions, and `X86_FEATURE_FRED` for the newer entry mechanism. Bug workarounds are tracked in the same style with constants such as `X86_BUG_SWAPGS`, also in that header.

Two accessors dominate feature tests. `boot_cpu_has()` queries a capability on the boot processor and is used where the decision is global to the machine. `cpu_feature_enabled()` is the preferred accessor in most code because it folds a compile-time static key together with the run-time bit, allowing the compiler to eliminate branches for features that are known to be absent in a given configuration. Reading a call to `cpu_feature_enabled(X86_FEATURE_LA57)` in `arch/x86/include/asm/pgtable_64_types.h` shows why this matters: the page-table code is compiled for both level counts, and the run-time value selects the active geometry without a full indirect branch on every lookup.

Capabilities can also be removed. `setup_clear_cpu_cap()` clears a bit when the kernel decides that a feature cannot be used, for example because a hypervisor advertises it incorrectly or because a workaround requires it to be disabled. The FRED initialization in `arch/x86/kernel/fred.c` uses this function to clear `X86_FEATURE_SYSFAST32` and `X86_FEATURE_SYSCALL32` after FRED is enabled. The general pattern is that the source tree defines what the kernel can do, CPUID and the command line constrain what a particular boot will do, and the capability bitmap is the run-time record of the outcome.

The low-level boot code cannot use these accessors because they depend on per-CPU state that is not yet initialized. That is why `arch/x86/kernel/head64.c` defines `__pgtable_l5_enabled` as a plain variable and why `arch/x86/boot/compressed/pgtable_64.c` calls `native_cpuid_eax()` and `cmdline_find_option_bool()` directly when it decides whether to enable the fifth level. The `no5lvl` command-line option is checked there, and `configure_5level_paging()` sets `pgdir_shift` and `ptrs_per_p4d` accordingly. This two-phase discovery — first with raw CPUID in compressed boot code, then through the capability bitmap in the generic kernel — is a recurring theme and explains why some decisions appear in two places.

## 2.3 Key data structures

### 2.3.1 Page-table entry types

The software view of the page table is built from a family of small wrapper structures defined in `arch/x86/include/asm/pgtable_types.h`. Each level has an unsigned-long value type and a one-field structure: `pgd_t` wraps `pgdval_t`, `p4d_t` wraps `p4dval_t`, `pud_t` wraps `pudval_t`, `pmd_t` wraps `pmdval_t`, and `pte_t` wraps `pteval_t`. The wrapper types exist so that the compiler can catch mistakes such as passing a middle-level entry where a leaf entry is expected. The field names are `pgd`, `p4d`, `pud`, `pmd`, and `pte` respectively. A parallel type, `pgprot_t`, wraps `pgprotval_t` and describes protection and memory-type bits independent of any particular level.

The same header defines the bit flags that give these entries meaning: `_PAGE_PRESENT`, `_PAGE_RW`, `_PAGE_USER`, `_PAGE_PWT`, `_PAGE_PCD`, `_PAGE_ACCESSED`, `_PAGE_DIRTY`, `_PAGE_PSE`, `_PAGE_GLOBAL`, and `_PAGE_NX`, among others. The combination of `_PAGE_PSE` (page-size extension) at a non-leaf level is what requests a large page. The `_PAGE_PWT` and `_PAGE_PCD` bits participate in memory typing, and the PAT mechanism gives them a wider meaning, which is covered in section 2.8.

The five level names are the canonical vocabulary of this chapter and of the memory chapters that follow. When a later chapter says "iterate the PTEs," it means entries of type `pte_t` at the last level. When it says "allocate a PMD," it means a middle-level table whose entries are `pmd_t`. Keeping these names straight is essential because the kernel's helper functions are named after exactly these types.

It is useful to see how the raw bits are packaged and unpacked. `pgd_val()`, `p4d_val()`, `pud_val()`, `pmd_val()`, and `pte_val()` extract the underlying unsigned long from each wrapper, while constructors such as `__pgprot()` build a protection value. Conversion helpers such as `pfn_pte()` and `pte_pfn()` translate between a page-frame number and a leaf entry, and `pfn_to_page()` maps a frame number to its software `struct page`. The address helpers `__pa()` and `__va()` convert between kernel virtual addresses and physical addresses using the direct map. Access to the protection bits goes through `pgprot_val()`. These are the primitives that all higher-level page-table manipulation is built from; Chapter 15 will use them when installing mappings and Chapter 13 when deciding which physical frames to hand out.

One design detail deserves emphasis because it prevents a class of bugs. A PTE that is not present need not be zero: the kernel deliberately stores swap information and other software state in non-present entries. The hardware ignores the bits of a non-present entry except for the present bit itself, so the remaining bits are available as scratch space. This is why predicates such as `pte_present()` and `pmd_leaf()` exist instead of raw bit tests, and why the page-fault path must distinguish a missing mapping from a swapped-out one. The hardware contract is narrow — present, protection, and memory-type bits — and the kernel layers software meaning on the bits the hardware does not interpret.

### 2.3.2 Descriptor and IDT structures

The interrupt descriptor table is an array of hardware descriptors. `arch/x86/include/asm/desc_defs.h` defines the relevant structures. `struct desc_struct` is an eight-byte segment descriptor with bit fields `limit0`, `base0`, `base1`, `type`, `s`, `dpl`, `p`, `limit1`, `avl`, `l`, `d`, `g`, and `base2`; it is used for the global descriptor table. `struct gate_struct`, typedef'd to `gate_desc`, is an interrupt gate with `offset_low`, `segment`, a `struct idt_bits` field, `offset_middle`, and on 64-bit systems `offset_high` and `reserved`. The nested `struct idt_bits` carries `ist`, `zero`, `type`, `dpl`, and `p`, which encode the interrupt-stack-table index, gate type, privilege level, and present bit. `struct desc_ptr` holds the `size` and `address` loaded by the `lidt` and `lgdt` instructions.

The kernel builds IDT entries from a convenience structure, `struct idt_data`, which has fields `vector`, `segment`, `bits`, and `addr`. Functions in `arch/x86/kernel/idt.c` such as `set_intr_gate()` convert an `idt_data` description into a `gate_desc` stored in the table. The `GATE_INTERRUPT`, `GATE_TRAP`, `GATE_CALL`, and `GATE_TASK` constants select the gate type. Reading an entry back is done with `gate_offset()` and `gate_segment()`, which reconstruct the handler address and selector from the split fields. The `idt_table` array itself is declared in `arch/x86/kernel/idt.c`, and `arch/x86/include/asm/desc.h` supplies helpers such as `get_cpu_gdt_rw()` and `native_load_idt()`.

The global descriptor table and task state segment deserve a brief mention because they are unavoidable even in a flat address model. Although segment bases are ignored for ordinary data accesses, the processor still needs valid descriptors for the code and data selectors it loads, and it needs a task-state segment that supplies the kernel stack pointer for privilege transitions. `struct ldttss_desc`, typedef'd to `tss_desc`, describes a task-state-segment descriptor in the GDT; `arch/x86/include/asm/desc_defs.h` shows its bit fields, including a 64-bit `base3` extension used in long mode. The GDT itself is an array of `struct desc_struct` accessed through `get_cpu_gdt_rw()` for writes and `get_current_gdt_ro()` for reads. Each CPU has its own copy so that the task-state segment can point at that CPU's kernel stack. This is the mechanism behind the statement in section 2.2.3 that segmentation is vestigial: the descriptors are still present and must be correct, but they no longer define a general address space.

The interrupt-stack table, or IST, is a related facility. A gate can name one of several IST slots in `struct idt_bits`, and the CPU switches to the corresponding stack pointer from the task-state segment when it takes that vector. This is how non-maskable interrupts, machine checks, and double faults get stacks that are separate from the ordinary kernel stack, so that a stack overflow in normal code does not prevent the kernel from reporting a severe event. `arch/x86/kernel/fred.c` mirrors this idea with `cpu_init_fred_rsps()`, which derives FRED stack pointers from the per-CPU interrupt-stack area using `__this_cpu_ist_top_va()`; the FRED stack levels replace the IST selection for processors using the newer mechanism. Both paths exist to solve the same hardware problem: an event must have somewhere reliable to run even when the current stack cannot be trusted.

### 2.3.3 The saved register frame: struct pt_regs

`struct pt_regs` is the single most cross-cutting structure in the entry path. It is defined twice in `arch/x86/include/asm/ptrace.h`, once for the 32-bit case and once for the 64-bit case; only the 64-bit definition concerns this book. Its layout is dictated by the hardware stack frame that the CPU builds on entry, plus the registers the kernel's assembly stubs push explicitly. The comment in the header distinguishes callee-preserved registers, which are saved only when a full frame is needed, from callee-clobbered registers, which are always saved.

The `cs` and `ss` fields are unions: `cs` can be read as a 16-bit selector, as a 64-bit `csx` slot, or as `struct fred_cs`, the FRED code-segment extension. That union is a compact illustration of a broader theme: the same in-memory frame must be interpretable by the legacy `iretq` return path and by the newer FRED `eret` return path, so the structure is deliberately overlaid. Later chapters that read or modify user registers — signal-frame setup, ptrace, and system-call argument handling — operate on this structure.

### 2.3.4 TLB state: struct tlb_state

`arch/x86/include/asm/tlbflush.h` defines `struct tlb_state`, the per-CPU bookkeeping that makes address-space switching and invalidation efficient. Its fields include `loaded_mm_asid` and `next_asid`, which track the currently active address-space identifier and the allocator for new ones; `invalidate_other`, which records that all non-current contexts need invalidation; `user_pcid_flush_mask`, a bit mask of user contexts pending a flush; and a `cr4` field that is the protected software shadow of control register 4. The most important field is `ctxs`, an array of `struct tlb_context` indexed by ASID. The header comments explain the invariant: for each context, `ctx_id` records which `mm_struct` the TLB's user entries came from, and the TLB never contains entries older than the recorded generation. The per-CPU instance is declared as `cpu_tlbstate`.

A companion structure, `struct tlb_state_shared`, holds `is_lazy`, which distinguishes actively using an address space, using the initial kernel address space, and lazily retaining a user address space. Lazy TLB mode is the optimization that lets a kernel thread run without immediately reloading the user page table, at the cost of a possible flush later. The design is a direct consequence of the hardware behavior described in section 2.6.

### 2.3.5 Pages and folios: names only

The software representation of a physical page is `struct folio` and `struct page`, both defined in `include/linux/mm_types.h`. A `struct folio` is the head of a possibly compound allocation and carries flags, an LRU list node, a mapping pointer, an index, mapcount and refcount fields, and memory-controller data. This chapter does not explain folios or the page allocator: those are owned by Chapter 13 and Chapter 15. The only point to take from here is that the physical page frames referenced by page-table entries are represented in software by these structures, and that the page-table code converts between entry PFNs and these structures through helpers such as `pgd_page()` and the per-level equivalents.

## 2.4 The 4- and 5-level page-table hierarchy

### 2.4.1 Level names and shifts

The hardware walks a tree of tables. Each table has 512 entries, indexed by nine bits of the linear address, and each entry points to the physical address of the next table or to a physical page. The level names, from the root down, are PGD, P4D, PUD, PMD, and PTE. In the four-level layout, the PGD is the top-level table and the P4D level is folded, meaning a single P4D entry effectively points at the PGD's child; in the five-level layout, the PGD gains a real ninth index bit and the P4D becomes a full 512-entry table. The kernel describes this with `CONFIG_PGTABLE_LEVELS`, which is greater than four in the five-level configuration and drives conditional compilation in `arch/x86/include/asm/pgtable_types.h`.

The shifts are defined in `arch/x86/include/asm/pgtable_64_types.h`. `PTRS_PER_PGD` is 512, `P4D_SHIFT` is 39, `PUD_SHIFT` is 30, `PMD_SHIFT` is 21, and `PTRS_PER_PTE` is 512; the PTE shift is 12 because pages are 4 KiB. `PGDIR_SHIFT` is the run-time variable `pgdir_shift`, initialized to 39 and raised to 48 when five-level paging is enabled. `PTRS_PER_P4D` is likewise a variable, `ptrs_per_p4d`, initialized to 1 and raised to 512. The values 39 and 48 are set in `arch/x86/boot/compressed/pgtable_64.c` by `configure_5level_paging()` and mirrored in `arch/x86/boot/startup/map_kernel.c`, which checks CR4's LA57 enable bit. Feature detection uses `cpu_feature_enabled(X86_FEATURE_LA57)`, where `X86_FEATURE_LA57` is defined in `arch/x86/include/asm/cpufeatures.h`.

The following diagram presents the level table in graphical form. It shows both layouts so that the folded fourth level in the four-level case is visible.

```mermaid
flowchart TB
    L["Linear address: 48-bit or 57-bit canonical"] --> M{"LA57 enabled?"}
    M -->|"no, 4 levels"| A4["PGD / PML4: bits 47:39"]
    M -->|"yes, 5 levels"| A5["PGD / PML5: bits 56:48"]
    A5 --> B5["P4D / PML4: bits 47:39"]
    A4 --> B4["P4D folded: single entry"]
    B5 --> C["PUD / PDPT: bits 38:30"]
    B4 --> C
    C --> D["PMD / PD: bits 29:21"]
    D --> E["PTE: bits 20:12"]
    E --> F["Physical page: offset bits 11:0"]
```

Each level occupies 4 KiB and holds 512 eight-byte entries, so an index consumes nine bits. The translation therefore decomposes a linear address into a chain of nine-bit indices plus a twelve-bit page offset. A 48-bit canonical address yields four indices and a 57-bit canonical address yields five. Matching the hardware's expectation, the top-level table is physical-page aligned, and CR3 holds that physical address plus optional caching and PCID bits.

### 2.4.2 Software page-table walk

The kernel walks the same hierarchy in software. The helper functions are level-specific and live in `arch/x86/include/asm/pgtable.h` and `arch/x86/include/asm/pgtable_64.h`. `pgd_index()`, `p4d_index()`, `pmd_index()`, and `pte_index()` extract the nine-bit slice at each level; `pud_index()` is defined in `arch/x86/include/asm/pgtable_64.h`. The descent functions `p4d_offset()`, `pud_offset()`, `pmd_offset()`, and `pte_offset_kernel()` take the parent entry and the address and return a pointer to the child entry. `p4d_offset()` is worth reading closely: if `pgtable_l5_enabled()` is false it simply casts the PGD pointer to a P4D pointer, which is the software expression of the folded level, otherwise it follows `pgd_page_vaddr()`.

Allocation is symmetric. `pgd_alloc()`, `p4d_alloc()`, `pud_alloc()`, and `pmd_alloc()` create the tables needed for a new address space, and the setters `set_pgd()`, `set_p4d()`, `set_pud()`, `set_pmd()`, and `set_pte()` write entries with the correct ordering and barriers. Predicates such as `pgd_leaf()`, `p4d_leaf()`, and `pmd_leaf()` report whether an entry maps a large page rather than pointing to a child table. Chapter 15 uses these helpers to install mappings in a process address space; this chapter only establishes what they mean.

One subtlety is that the software walk must agree with the hardware walker about the active number of levels at all times, including during early boot before the normal feature-detection machinery is available. The header `arch/x86/include/asm/pgtable_64_types.h` handles this with a compile-time switch: when `USE_EARLY_PGTABLE_L5` is defined, `pgtable_l5_enabled()` returns the variable `__pgtable_l5_enabled` directly, because `cpu_feature_enabled()` is not yet usable; otherwise it consults the CPU feature bit. `arch/x86/kernel/head64.c` defines that variable precisely because it must be available before the rest of the kernel initializes.

### 2.4.3 Early boot page tables

`arch/x86/kernel/head64.c` shows the hierarchy being built before the generic kernel starts. The function `__early_make_pgtable()` walks `early_top_pgt`, the boot-time top-level table, using a pool of `early_dynamic_pgts` intermediate tables. It descends through `pgd_index()`, `p4d_index()`, `pud_index()`, and `pmd_index()`, allocating any missing table from the pool and installing it with `_KERNPG_TABLE` flags. The recheck at the `again:` label handles the case where the pool is exhausted, in which case `reset_early_page_tables()` clears the table and the walk restarts. This code is deliberately simple and self-contained because it runs before memory management is initialized.

`x86_64_start_kernel()` is the entry point called with a pointer to the real-mode boot data. Its build-time assertions check that the module and kernel-image mappings fit within the chosen level geometry. It calls `cr4_init_shadow()`, resets the early page tables, adjusts the virtual-memory base variables for five-level paging, clears the BSS with `clear_bss()`, clears the initial top-level table, and runs `kasan_early_init()`, `sme_early_init()`, and `tdx_early_init()` in an order chosen so that later steps can safely take page faults. It then calls `__native_tlb_flush_global()` to discard stale global TLB entries from the trampoline, installs an early IDT handler with `idt_setup_early_handler()`, copies the boot parameters with `copy_bootdata()`, loads microcode on the boot processor with `load_ucode_bsp()`, and installs the kernel's high mapping before transferring to `x86_64_start_reservations()`, which eventually calls `start_kernel()`. The ordering is a useful checklist of what must be true before generic kernel code can run: page tables, sanitizer shadow, encryption masks, TLB state, IDT, boot data, and a high-half kernel mapping.

## 2.5 Address translation control flow

### 2.5.1 The translation flowchart

The following flowchart traces a single linear address from the CPU to a physical byte and shows the fault path that dominates the design of the memory subsystem.

```mermaid
flowchart TD
    A["CPU emits linear address"] --> B["CR3 supplies top-table physical base"]
    B --> C{"Level entry present?"}
    C -->|"no"| PF["Page fault: vector 14, CR2 = address"]
    C -->|"yes"| D{"Large-page bit set?"}
    D -->|"yes"| E["Physical address from this entry + offset"]
    D -->|"no"| F["Follow entry to next table"]
    F --> C
    E --> G{"Protection and memory type OK?"}
    G -->|"no"| PF
    G -->|"yes"| H["Access physical memory"]
    PF --> I["Kernel fault handler: do_user_addr_fault or early fixup"]
```

The hardware walker performs this traversal for every access unless the translation is cached. The "present" check corresponds to `_PAGE_PRESENT` in the entry; the protection check covers user/supervisor, read/write, and no-execute bits. The memory-type check is not a separate fault condition in the same sense, but the PAT and MTRR state determines caching behavior and write combining, which is why memory typing is configured before the kernel relies on device memory mappings.

### 2.5.2 What the fault path means

A missing translation is not an error to be hidden; it is the mechanism by which the kernel implements demand paging, copy-on-write, and file-backed mappings. The CPU reports the fault with vector 14, places the faulting linear address in CR2, and pushes an error code that encodes whether the access was a read or write, user or supervisor, and whether the cause was a missing page, a protection violation, or a non-canonical address. `do_early_exception()` in `arch/x86/kernel/head64.c` handles the special case of faults during boot: for a page fault it calls `early_make_pgtable()` with the address from `native_read_cr2()`, and if that succeeds the instruction is retried. Once the kernel is fully initialized, the fault goes to the ordinary handler, and Chapter 15 picks up the story with `do_user_addr_fault()` and `handle_mm_fault()`.

The error code itself is a small hardware word whose bits the kernel decodes. Bit zero, named `X86_PF_PROT`, distinguishes a protection violation from a genuinely absent translation; bit one, `X86_PF_WRITE`, reports a write access; bit two, `X86_PF_USER`, reports that the fault came from user mode; bit three, `X86_PF_RSVD`, reports a reserved-bit violation; bit four, `X86_PF_INSTR`, reports an instruction fetch; and bit five, `X86_PF_PK`, reports a protection-key violation. These constants are defined as individual bits in `arch/x86/include/asm/trap_pf.h`, and the fault handler combines them into flags that drive the decision. This is why the full error code is saved in `orig_ax` rather than discarded. The protection bit of the error code distinguishes a translation that was absent from one that existed but violated protection, which is the difference between allocating a page and sending a signal.

A worked example makes the flow concrete. Suppose user code dereferences an address in the first 4 KiB of a heap mapping that has not yet been faulted in. The hardware walks the top table using the top index and finds a present P4D entry, descends through PUD and PMD entries that are also present, and reaches a PTE whose present bit is clear. It raises vector 14, writes the linear address into CR2 with `native_read_cr2()` as the kernel later reads it, and pushes an error code with the write bit and user bit set. The page-fault kernel entry saves the register frame into `struct pt_regs`, and the fault handler reads the address and error code, consults the virtual memory area covering that address, and calls `handle_mm_fault()`. If the fault is a legitimate demand fault, the handler allocates storage, installs a PTE with `set_pte()`, and returns; the instruction is then retried and the hardware walk succeeds using the now-cached translation. The important point for this chapter is that every step before `handle_mm_fault()` is dictated by the hardware model described here, and every step after it is owned by Chapter 15.

The division of ownership matters. This chapter owns the hardware fact that a fault carries a vector, an address in CR2, and an error code. Chapter 15 owns the software policy that decides whether to allocate a page, read a file page, or deliver a signal. Keeping the boundary clean avoids duplicating the fault-handling description in two places.

### 2.5.3 Large pages

The walker can stop early. If the PSE bit is set in a directory entry, that entry maps a large page directly: a PMD entry can map a 2 MiB page and a PUD entry can map a 1 GiB page. The kernel uses this to reduce pressure on the TLB and to reduce the number of page-table levels the hardware must traverse for hot ranges. In `arch/x86/kernel/head64.c`, `early_pmd_flags` is initialized from `__PAGE_KERNEL_LARGE` with the global and no-execute bits removed, because the early mapping must be usable across the trampoline handoff. The leaf predicates mentioned earlier, `pmd_leaf()` and `pud_leaf()` where present, let the software walk detect the same condition that the hardware walker detects from the PSE bit. Transparent huge pages are a policy layered on this hardware facility and are owned by Chapter 15.

## 2.6 TLB, PCID, and invalidation

### 2.6.1 Why a translation cache exists

Walking four or five levels for every memory access would be prohibitively expensive, so the processor caches recent translations in the translation lookaside buffer. Each TLB entry effectively records "for this address-space context, this virtual page maps to this physical page with these permissions and this memory type." The cache is tagged, which means a translation for one address space is not automatically valid for another. The kernel must therefore do two things correctly: give address spaces distinct tags where the hardware supports it, and invalidate stale entries whenever a mapping changes.

Loading CR3 changes the active top-level page table and, on processors without tagged translation, invalidates the entire TLB. That is correct but expensive: a context switch would throw away every cached translation. Process-context identifiers, or PCID, avoid this. When PCID is enabled, the low bits of CR3 carry an identifier, and translations are tagged with it. Switching to a different address space then changes the tag without flushing the cache, so useful translations from other contexts survive. The feature bit is `X86_FEATURE_PCID` and the invalidation instruction is enabled by `X86_FEATURE_INVPCID`, both defined in `arch/x86/include/asm/cpufeatures.h`. The control-register bit is documented in `arch/x86/include/asm/processor-flags.h`, which notes that when CR4's PCID enable is set, CR3's low twelve bits are the address-space ID, and that `CR3_PCID_MASK` selects those bits.

### 2.6.2 Address-space identifiers in the kernel

The kernel implements PCID through the `struct tlb_state` structure described earlier. `loaded_mm_asid` is the currently active identifier and `next_asid` allocates new ones from `TLB_NR_DYN_ASIDS`. The `ctxs` array records which `mm_struct` each identifier was last used for and at what generation, so the kernel can reason about whether cached entries are still current. `user_pcid_flush_mask` records user contexts that need a flush before reuse, and `invalidate_other` records that all non-current contexts were invalidated by a global operation. The per-CPU `cpu_tlbstate` is aligned to a cache line because it is touched on every context switch.

The context-switch function `switch_mm_irqs_off()` uses this state to decide whether CR3 must be reloaded and whether the previous address space can be retained lazily. `struct tlb_state_shared`'s `is_lazy` flag captures the three possible states described in the header: actively using an address space, using the initial kernel address space, or lazily retaining a user address space. The result is that a kernel thread entering from user mode does not necessarily flush the user translations, because the kernel expects to return to the same user address space shortly. This optimization is only safe because the hardware tags translations and the kernel tracks generations.

### 2.6.3 Invalidation primitives

When a page-table entry changes, the kernel must ensure that no stale translation survives. `arch/x86/include/asm/tlbflush.h` exposes a family of primitives for different scopes. `__flush_tlb_all()` discards all translations, including global ones; `flush_tlb_local()` discards translations on the current CPU; `flush_tlb_one_user()` and `flush_tlb_one_kernel()` invalidate a single page for user or kernel address space; and `flush_tlb_multi()` coordinates invalidation across a set of CPUs. The higher-level `flush_tlb_mm_range()` and `flush_tlb_kernel_range()` select the appropriate primitive based on the number of pages and the address-space state. Reading CR3 with `read_cr3_pa()` and writing it with `write_cr3()` or `load_cr3()` are the low-level operations under these helpers, and `native_write_cr3()` is the architecture primitive used by the PCID-aware paths.

The reason to have so many scopes is cost. Invalidating a single page is far cheaper than invalidating an address space, which is cheaper than a global flush, which is cheaper than an interprocessor broadcast. The kernel chooses the narrowest scope that guarantees correctness. For example, changing one PTE in a process usually requires only a single-page invalidation on the CPUs running that process, while changing a kernel mapping may require a global flush. Chapter 12 covers the synchronization that makes these cross-CPU operations safe, and Chapter 15 covers the page-fault paths that call them.

### 2.6.4 Generations and the switch sequence

Correct invalidation across many CPUs is made tractable by a generation counter. The `tlb_gen` counter in `mm->context` (`arch/x86/include/asm/mmu.h:40`), mirrored in each per-CPU `struct tlb_context` slot (`arch/x86/include/asm/tlbflush.h:69-72`), is a monotonically increasing sequence number for the address space. When a page-table change requires invalidation, the kernel advances the generation and records which CPUs must catch up. On each relevant CPU, the flush machinery compares the generation it has observed with the current one and performs only the work needed to bring them into agreement. This is why the comments in `arch/x86/include/asm/tlbflush.h` describe the invariant that the TLB never contains entries older than the recorded generation: the generation number is the proof that a cached translation is still trustworthy.

The following flowchart shows the decisions a CPU makes during a context switch when PCID is available. It is a simplified view of the logic around `switch_mm_irqs_off()`, but it captures the hardware-relevant choices.

```mermaid
flowchart TD
    A["Switch to a new mm_struct"] --> B{"Same ASID as current?"}
    B -->|"yes"| C["Reuse translations; no CR3 reload needed"]
    B -->|"no"| D{"New ASID available?"}
    D -->|"yes"| E["Load CR3 with new PCID tag"]
    D -->|"no"| F["Recycle an ASID: flush that context first"]
    F --> E
    E --> G{"Address space changed while away?"}
    G -->|"yes"| H["Honor user_pcid_flush_mask; flush stale context"]
    G -->|"no"| I["Keep cached translations"]
    C --> J["Continue in new address space"]
    H --> J
    I --> J
```

The left branch is the payoff of PCID: returning to the same address space within the cache's lifetime requires no reload at all. The recycle branch is the cost: when all address-space identifiers are in use, the kernel must reclaim one, and `user_pcid_flush_mask` records that the recycled identifier's translations cannot be trusted until explicitly flushed. The `invalidate_other` flag in `struct tlb_state` handles the rarer case where a global operation forces all non-current contexts to be invalidated at the next switch. Together these fields let the kernel translate a hardware limitation — a finite number of tags — into a bookkeeping problem with a clear correctness rule.

Lazy TLB mode fits into the same picture. When a CPU enters a kernel thread, `struct tlb_state_shared`'s `is_lazy` flag records that the user address space is retained only heuristically. The CPU keeps the user CR3 loaded and avoids a reload on the assumption that it will soon return to the same user process. If that assumption fails, the generation check forces a flush. This optimization is only meaningful because the hardware tags translations and because the kernel tracks which address space each tag belongs to; without PCID, the reload cost would dominate and the lazy optimization would be far less useful.

## 2.7 Page-table isolation

One of the most consequential uses of the two-CR3 pattern is page-table isolation, a mitigation that keeps the kernel's mappings out of the user-visible page table. The implementation lives in `arch/x86/mm/pti.c`. The central idea is that each process has two top-level tables: a kernel copy with the full mapping and a user copy in which most kernel entries are absent. On entry, the kernel switches CR3 to the kernel copy; on exit, it switches back. PCID makes this affordable because the two tables can carry different context identifiers, so neither switch necessarily flushes the other's translations.

The configuration symbol matters here. In this tree the option is `CONFIG_MITIGATION_PAGE_TABLE_ISOLATION`, defined in `arch/x86/Kconfig` with `default y`; it is not spelled out as a line in `arch/x86/configs/x86_64_defconfig`, so it is enabled by default in the reference build. Older documentation and older trees used the shorter `CONFIG_PAGE_TABLE_ISOLATION` name; the 7.4 symbol is the one to use when reading the source.

The boot path begins with `pti_check_boottime_disable()`, which consults the `pti` and `nopti` command-line parameters parsed by `pti_parse_cmdline()` and `pti_parse_cmdline_nopti()`, and disables the mitigation automatically when the CPU is not affected by the relevant speculation bug. `pti_init()` builds the user copy of the kernel page tables. It uses `pti_user_pagetable_walk_p4d()`, `pti_user_pagetable_walk_pmd()`, and `pti_user_pagetable_walk_pte()` to create the parallel tables, and `pti_clone_pgtable()` to copy selected ranges. The ranges include the user-shared area via `pti_clone_user_shared()`, the entry code via `pti_clone_entry_text()`, and the kernel text via `pti_clone_kernel_text()`. `pti_set_kernel_image_nonglobal()` adjusts global bits so that the split is effective, and `pti_setup_vsyscall()` arranges the special-case vsyscall mapping. `pti_finalize()` completes the setup after the initial process is running.

The function `__pti_set_user_pgtbl()` is the hook that keeps the two top-level tables in sync: whenever a top-level user entry is written, it also writes the corresponding entry in the kernel table, applying `_PAGE_NX` to user-visible kernel entries. Reading this function makes the invariant concrete — the two tables are not independent copies but are maintained in lockstep for the entries that must agree. Security hardening owns the policy discussion of PTI in Chapter 27; this section owns the hardware and paging mechanics.

## 2.8 PAT and memory types

### 2.8.1 From PTE bits to memory types

Caching behavior is part of the page-table contract. Two bits in every entry, `_PAGE_PWT` (write-through) and `_PAGE_PCD` (cache disable), have traditional meanings, but the page attribute table, or PAT, expands the encoding so that a small number of PTE bits select from a larger set of memory types. The kernel represents a memory type with the `enum page_cache_mode` values in `arch/x86/include/asm/pgtable_types.h`, including `_PAGE_CACHE_MODE_WB`, `_PAGE_CACHE_MODE_WC`, `_PAGE_CACHE_MODE_UC_MINUS`, and `_PAGE_CACHE_MODE_UC`. The file `arch/x86/include/asm/pgtable.h` defines `pgprot_noncached()` in terms of `cachemode2protval(_PAGE_CACHE_MODE_UC_MINUS)`, and `pgprot_writecombine()` is declared in `arch/x86/include/asm/pgtable_types.h` and implemented in `arch/x86/mm/pat/memtype.c`.

The practical effect is that device memory, frame buffers, and coherent DMA buffers can be mapped with uncacheable or write-combining semantics even though the underlying physical pages are ordinary. The kernel tracks these attributes across aliasing mappings, because the same physical page can be mapped with different cache modes in different virtual ranges and the hardware requires the effective type to be consistent.

### 2.8.2 The memory-type tracker

`arch/x86/mm/pat/memtype.c` implements the tracking. `pat_bp_init()` and `pat_cpu_init()` program the PAT MSR with the kernel's chosen encoding, with `pat_bp_init()` handling the boot processor and `pat_cpu_init()` each CPU as it is brought up. `memtype_reserve()` records a requested type for a physical range, checking for conflicts with existing mappings, and `memtype_free()` releases a range. These functions are called by device drivers and by the mapping layer when a debug or write-combining mapping is requested. The file's comments explain that PAT supersedes the older range-based mechanism in a compatible way and that the kernel relies on PAT for fine-grained control.

The set of memory types is small but semantically distinct. The following table summarizes the types the kernel tracks and the behavior the hardware provides; the names are the `enum page_cache_mode` values from `arch/x86/include/asm/pgtable_types.h`.

| Memory type | Kernel name | Hardware behavior | Typical use |
|---|---|---|---|
| Write-back | `_PAGE_CACHE_MODE_WB` | Reads and writes cached; write-back on eviction | Normal RAM, the default |
| Write-combining | `_PAGE_CACHE_MODE_WC` | Writes buffered and combined, reads may be cached | Frame buffers, device memory |
| Uncacheable minus | `_PAGE_CACHE_MODE_UC_MINUS` | Uncached, but may be upgraded by MTRR | Fallback for device mappings |
| Uncacheable | `_PAGE_CACHE_MODE_UC` | Fully uncached, strong ordering | MMIO, coherent device registers |
| Write-through | `_PAGE_CACHE_MODE_WT` | Writes go to memory and cache | Rare, legacy-friendly mappings |

`pgprot_writecombine()` and `pgprot_noncached()` are the two entry points most drivers use; both take an existing `pgprot_t` and rewrite only the memory-type bits, preserving the rest of the protection. `cachemode2protval()` performs the final encoding into the PTE bits that the hardware interprets. When a mapping is changed with `mprotect()`, the kernel must preserve PAT and encryption bits, which is why `arch/x86/include/asm/pgtable.h` contains explicit logic to compare the old and new cache modes rather than blindly replacing the protection value.

The reason aliasing is delicate is that the effective memory type is not chosen by one PTE alone. The PAT MSR selects an attribute for each entry, and the older range-based mechanism can still contribute a type for a physical range. When two virtual mappings of the same physical page disagree, the hardware applies a precedence rule that generally favors the more conservative type. `memtype_reserve()` and `memtype_free()` exist to keep the kernel's own record consistent so that a driver asking for a write-combining mapping is told about a conflict rather than silently receiving a different type. The file `arch/x86/mm/pat/memtype.c` documents that PAT works through page-table entries rather than explicit physical ranges, which is precisely why this topic belongs in a chapter about paging hardware.

The configuration symbol `CONFIG_X86_PAT` is `def_bool y` in `arch/x86/Kconfig` and is therefore enabled in the reference build; it is not listed explicitly in `arch/x86/configs/x86_64_defconfig`. The source file also notes that PAT support can be disabled from the command line. A reader who wants the full design rationale should consult `Documentation/arch/x86/pat.rst`, which is the official description and is listed in the further-reading section.

### 2.8.3 Protection keys as a paging feature

Protection keys are a second example of paging hardware carrying extra state in an otherwise ordinary translation. When the `X86_FEATURE_PKU` capability is present and the `X86_CR4_PKE` bit is set in CR4, each user page-table entry can be tagged with a four-bit key, and a per-thread register holds the access rights for each key. A data access is then checked against the rights of the key selected by the PTE, on top of the ordinary read/write and user/supervisor checks. This is the source of the `X86_PF_PK` bit in the page-fault error code described in section 2.5: a fault caused by a protection-key violation is reported distinctly from an ordinary protection fault. The kernel exposes key management to user space, and the policy and system-call side of that feature are owned elsewhere; the point to retain here is that the hardware folds an extra permission dimension into the same page walk. It is a reminder that the bits of a page-table entry are not limited to the present, protection, and memory-type roles emphasized above — the architecture reserves some to select additional state, and the kernel's entry wrappers must preserve them when entries are rewritten.

## 2.9 The hardware exception model

### 2.9.1 IDT entries and descriptor setup

The interrupt descriptor table has 256 entries, each a 16-byte `gate_desc` on x86-64 in `idt_table`. A vector is simply an index into this table. The CPU consults the IDT base loaded with `lidt` via `native_load_idt()`, reads the gate at the vector's index, checks the gate's present bit and privilege level, and transfers control to the handler address assembled from the gate's split offset fields. If the gate specifies an interrupt-stack-table index in `struct idt_bits`, the CPU also switches to the corresponding stack, which is how nested and high-priority events get separate stacks.

`arch/x86/kernel/idt.c` builds the table. `set_intr_gate()` installs a handler for a vector with the appropriate type and descriptor privilege level. `idt_setup_early_handler()` installs a minimal table for boot, and `idt_setup_traps()` installs the handlers for the architecture's exception vectors. `idt_invalidate()` installs an invalid IDT, which is used when a newer entry mechanism takes over and any further IDT use would be a bug. The exception vectors themselves are named in `arch/x86/include/asm/trapnr.h`, with constants such as `X86_TRAP_PF` for page fault, `X86_TRAP_DB` for debug, `X86_TRAP_NMI` for non-maskable interrupt, `X86_TRAP_MC` for machine check, and `X86_TRAP_DF` for double fault; `arch/x86/kernel/head64.c` uses `X86_TRAP_PF`, `X86_TRAP_VC`, and `X86_TRAP_VE` in its early handler.

### 2.9.2 Faults, traps, and interrupts

The architecture divides events by how they report the return address. A fault reports the address of the instruction that caused it, so the instruction can be retried; a page fault is the canonical example. A trap reports the address of the next instruction, because the trap is not retryable; a breakpoint is the canonical example. An abort reports no useful address and indicates a severe error. Hardware interrupts are asynchronous events delivered through the same table. The kernel's handler entry points and the `vector` field of `struct idt_data` encode which category applies.

Two details matter for later chapters. First, some exceptions push an error code and some do not, which is why the entry stubs must be tailored per vector and why `orig_ax` in `struct pt_regs` is overloaded. Second, the privilege transition is part of the gate: an interrupt gate clears interrupts on entry, while a trap gate does not. These differences are owned by Chapter 10, which covers the interrupt controller, threaded handlers, softirqs, and workqueues in detail. This chapter's contribution is the descriptor-table model and the vector vocabulary.

The exception vectors are numbered in `arch/x86/include/asm/trapnr.h`, and knowing the low ones by category is useful when reading early boot code. `X86_TRAP_DE` is divide-by-zero, `X86_TRAP_DB` is the debug exception, `X86_TRAP_NMI` is the non-maskable interrupt, `X86_TRAP_BP` is the breakpoint trap, `X86_TRAP_UD` is invalid opcode, `X86_TRAP_DF` is double fault, `X86_TRAP_TS` is an invalid task-state segment, `X86_TRAP_GP` is a general-protection fault, `X86_TRAP_PF` is the page fault, `X86_TRAP_MC` is a machine check, `X86_TRAP_VE` is a virtualization exception, `X86_TRAP_CP` is a control-protection exception, and `X86_TRAP_VC` is a VMM communication exception. These constants are used directly in kernel code: `arch/x86/kernel/head64.c` tests `X86_TRAP_PF`, `X86_TRAP_VC`, and `X86_TRAP_VE` in `do_early_exception()`, while the FRED stack-level assignments in `arch/x86/kernel/fred.c` use `X86_TRAP_DB`, `X86_TRAP_NMI`, `X86_TRAP_MC`, and `X86_TRAP_DF`.

The distinction between faults, traps, and aborts maps onto these vectors. Faults such as `X86_TRAP_PF` and `X86_TRAP_GP` are restartable, so the saved `ip` points at the instruction to retry. Traps such as `X86_TRAP_BP` report the following instruction, because the trapped instruction has already completed. Aborts such as `X86_TRAP_DF` report no reliable address and indicate that the machine could not deliver an earlier exception. This is why double fault gets a dedicated stack: the whole point of a double-fault stack is to have a known-good context in which to report that the first attempt at delivery failed. In `arch/x86/kernel/fred.c`, `FRED_DF_STACK_LEVEL` is set to the highest level precisely because a double fault under FRED basically means the stack that was selected was unusable.

A subtle but important point is that the IDT and FRED are alternatives, not partners. Once `cpu_init_fred_exceptions()` sets `X86_CR4_FRED` and calls `idt_invalidate()`, the hardware no longer consults the IDT for event delivery; the entry point comes from the FRED configuration MSR instead. The kernel keeps the IDT setup code for the boot path and for processors without FRED, but the steady-state delivery mechanism is selected by the control register. This is a clean example of a hardware generation boundary: the source tree supports both, the capability bitmap says which is active, and the configuration MSR or IDT base register tells the CPU where to go.

### 2.9.3 FRED

Flexible Return and Event Delivery, or FRED, is a newer hardware event-delivery mechanism that is present in the 7.4 tree. Its implementation lives in `arch/x86/kernel/fred.c`, with register definitions in `arch/x86/include/asm/fred.h` and entry code in `arch/x86/entry/entry_fred.c`. FRED replaces the legacy ring-transition machinery with a defined entry point and a stack-level model. The CPU consults `MSR_IA32_FRED_CONFIG` for the entry point and redzone setting, `MSR_IA32_FRED_STKLVLS` for the stack level assigned to each vector, and `MSR_IA32_FRED_RSP0` through `MSR_IA32_FRED_RSP3` for the stack pointers.

`cpu_init_fred_exceptions()` performs the initialization. It loads a known kernel data segment with `loadsegment()` to avoid a subtle fault on the first return, writes the configuration and stack MSRs with `wrmsrq()`, sets `X86_CR4_FRED` in CR4 with `cr4_set_bits()`, and calls `idt_invalidate()` because the IDT is no longer used for event delivery. It also clears `X86_FEATURE_SYSFAST32` and `X86_FEATURE_SYSCALL32` with `setup_clear_cpu_cap()`. `cpu_init_fred_rsps()` programs the stack levels from macros `FRED_DB_STACK_LEVEL`, `FRED_NMI_STACK_LEVEL`, `FRED_MC_STACK_LEVEL`, and `FRED_DF_STACK_LEVEL`, deriving the actual stack pointers from the per-CPU interrupt-stack area with `__this_cpu_ist_top_va()`. The reason debug, NMI, and machine-check events get separate stacks is stated in the comments: it prevents overflow of the kernel stack when these events occur in kernel context. The entry point `asm_fred_entrypoint_user` is written into the configuration MSR, and the FRED frame layout is the one partially described by the `fred_cs` member of `struct pt_regs`.

FRED is a hardware foundation, so describing its configuration is in scope here. The full event delivery path, including how FRED interacts with interrupt handlers, is owned by Chapter 10 and is only linked from here.

## 2.10 System-call entry via entry_SYSCALL_64()

The system-call path is the most frequently exercised transition from user to kernel mode, and its hardware entry point is a canonical symbol. The kernel programs `MSR_LSTAR` with the address of `entry_SYSCALL_64()` during CPU initialization in `arch/x86/kernel/cpu/common.c`, using `wrmsrq()`. The symbol is declared in `arch/x86/include/asm/proto.h` and defined in `arch/x86/entry/entry_64.S`, where `SYM_CODE_START(entry_SYSCALL_64)` marks the assembly entry and `SYM_CODE_END` closes it. The fast path executes with interrupts disabled and performs a `swapgs` to exchange the user and kernel GS bases before touching per-CPU state. It saves the user stack and register frame, moves into the kernel stack, and calls `do_syscall_64()`, declared in `arch/x86/include/asm/syscall.h` and defined in `arch/x86/entry/syscall_64.c`. That function reads the system-call number from `orig_ax`, bounds-checks it against the syscall table, and dispatches to the generated table in `arch/x86/entry/syscalls/syscall_64.tbl`.

> **Concept anchor (C1):** At the operating-system level, privilege separates untrusted user execution from kernel execution, and the system-call boundary is the single controlled crossing where a service request can be checked before it reaches privileged state. The kernel must implement that crossing as an explicit, hardware-mediated gate: enter through a fixed entry point with the privilege change performed by the processor, save the user context in a kernel-controlled frame, dispatch only after validation, and restore state on the way out. The `MSR_LSTAR` entry point, `swapgs`, and the `entry_SYSCALL_64` symbol described here are the machine-level half of that boundary; the syscall table, argument ABI, tracing, seccomp filtering, and the vDSO are owned by [Chapter 6, System calls and entry](06-system-calls-and-entry.md), which this chapter merely links to for the policy side.

The path then exits through `entry_SYSCALL_64_after_hwframe`, restores the register frame, executes `swapgs` again, and returns with the `sysret` instruction. The helper `ip_within_syscall_gap()` in `arch/x86/include/asm/ptrace.h` checks whether an instruction pointer lies between `entry_SYSCALL_64` and `entry_SYSCALL_64_safe_stack`; its callers — `vc_switch_off_ist()` in `arch/x86/kernel/traps.c` and `on_vc_stack()` in `arch/x86/coco/sev/noinstr.c` — use it to treat such a stack pointer as untrusted user state, which shows how the assembly labels become observable to the rest of the kernel.

The sequence diagram below shows the hardware-relevant portion of the entry and exit path. It omits the ABI details owned by Chapter 06 and focuses on the register and stack transitions.

```mermaid
sequenceDiagram
    participant U as User code
    participant C as CPU
    participant E as entry_SYSCALL_64
    participant K as do_syscall_64
    U->>C: syscall instruction, number in RAX
    C->>C: Read MSR_LSTAR entry point
    C->>E: Transfer with privileges changed
    E->>E: swapgs, save pt_regs, switch to kernel stack
    E->>K: Call with regs and number
    K->>K: Bounds-check number, dispatch from table
    K-->>E: Return value in RAX
    E->>E: Restore pt_regs, swapgs back
    E->>C: sysret
    C->>U: Resume after syscall
```

Three hardware facts are worth pulling out of that sequence. The CPU, not software, performs the privilege change and loads the entry point from the MSR. Software must immediately establish a trusted kernel stack and GS base, because until it does, per-CPU accesses would use the user-controlled GS base. And the return path must undo the swap in the reverse order, which is why the assembly is careful about the window between `swapgs` instructions; the `entry_SYSCALL_64_safe_stack` label marks the point after which the stack is known-good, and the `ip_within_syscall_gap()` check in `arch/x86/include/asm/ptrace.h` relies on that boundary.

Chapter 06 owns the system-call ABI, the table, wrappers, argument passing, ptrace, seccomp, and the vDSO. This chapter establishes only the hardware facts: the entry point is a symbol in the assembly file, the CPU reaches it through an MSR, the transition uses `swapgs` and the GS-base pair, and the saved state is `struct pt_regs`. Readers should follow the link to Chapter 06 for the policy and dispatch details rather than expecting them here. In a FRED-enabled configuration, a separate entry file `arch/x86/entry/entry_fred.c` handles system calls through the FRED event path, and `do_syscall_64()` is shared; the ABI-level treatment still belongs to Chapter 06.

## 2.11 Interactions with other subsystems

The hardware foundations described here are consumed throughout the book. The relationships are best expressed as links to the owning chapters, so that each mechanism is described exactly once.

- [Chapter 1, Architecture overview](01-architecture-overview.md) supplies the source-tree vocabulary and the configuration baseline used in this chapter.
- [Chapter 3, Boot and initialization](03-boot-and-initialization.md) continues from `x86_64_start_kernel()` and the early page tables described in section 2.4.
- [Chapter 6, System calls and entry](06-system-calls-and-entry.md) owns the ABI, syscall table, seccomp, and vDSO that build on `entry_SYSCALL_64()`.
- [Chapter 9, Program execution](09-program-execution.md) maps ELF segments into the address spaces whose translation is described here.
- [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md) owns the interrupt controller, handler registration, and the full FRED delivery path.
- [Chapter 13, Physical memory management](13-physical-memory.md) owns `struct folio`, the page allocator, and the physical pages that page-table entries reference.
- [Chapter 15, Process address space](15-process-address-space.md) owns `mm_struct`, VMAs, page-fault handling, and transparent huge pages that use the walk helpers described here.
- [Chapter 27, Security and hardening](27-security-and-hardening.md) owns the policy discussion of PTI and CET.
- [Chapter 29, Virtualization](29-virtualization.md) builds on the descriptor tables and control registers that a hypervisor must virtualize.

These links are deliberately one-directional where ownership is concerned: this chapter describes what the hardware provides, and the owning chapters describe what the kernel decides. The following diagram summarizes which hardware foundation each major consumer relies on, so that a reader can see the shape of the dependency graph at a glance.

```mermaid
flowchart LR
    subgraph HW["Hardware foundations in this chapter"]
        PT["Paging hierarchy and walk"]
        TL["TLB, PCID, invalidation"]
        ID["IDT and FRED delivery"]
        EN["System-call entry and GS base"]
        MT["PAT memory types"]
    end
    PT --> CH03["Boot: early page tables"]
    PT --> CH13["Physical memory: frames"]
    PT --> CH15["Address space: faults and VMAs"]
    TL --> CH15
    TL --> CH05["Scheduling: context switch"]
    ID --> CH10["Interrupts and exceptions"]
    EN --> CH06["System calls and entry"]
    EN --> CH09["Program execution"]
    MT --> CH19["Page cache and writeback"]
    ID --> CH27["Security and hardening"]
    ID --> CH29["Virtualization"]
```

The diagram is a map of vocabulary, not of call graphs. It shows, for example, that scheduling touches this chapter through address-space switching and TLB invalidation but does not re-derive the PCID rules, and that security hardening touches it through PTI and control-flow enforcement but links back here for the paging mechanics. When a later chapter needs one of these mechanisms, it should link here rather than restate the hardware description. That convention is what keeps a book of this size internally consistent.

A final consolidation of the chapter's core claims is useful before moving on. The x86-64 kernel runs in long mode, where ordinary segmentation is vestigial and only FS and GS bases carry practical meaning. Address translation is a four- or five-level walk chosen at run time from the LA57 feature, with a fixed 512-way branching factor at each level and 4 KiB pages at the leaf. The hardware caches translations in a tagged TLB, and the kernel uses PCID identifiers and generation counters to keep those caches coherent across context switches. Memory types are encoded in page-table entries through PAT and tracked in software to avoid aliasing conflicts. Exceptions and interrupts are delivered through gates selected by vector, with FRED available as a newer alternative that replaces IDT-based delivery. And system calls enter through a fixed assembly symbol reached via an MSR, with a carefully ordered GS-base swap. Every one of these statements is backed by a source path or symbol cited above, and each is a premise of a later chapter.

## 2.12 Then and now

> **Then and now:** The 2.6-era description of x86 memory management was organized around 32-bit protected mode and PAE paging, with a three-level table and a segmented address model that still shaped how the kernel thought about memory. Linux 7.4 on x86-64 runs in long mode with a four- or five-level table selected through LA57, flat addresses, segmentation reduced to the FS/GS base mechanism, PCID-tagged TLBs, and FRED available as an alternative to IDT-based event delivery (both implementations coexist in the tree). Consequently, 32-bit protected mode and PAE material, along with the i386 execution environment, are out of scope for this book; they are mentioned here only to mark the boundary. The paging hierarchy, TLB, PAT, exception, and entry mechanisms described above are the ones that 7.4 kernel code actually uses.

## 2.13 Configuration labels

The following config-dependent features are mentioned in this chapter, labeled with their exact symbols and their state in the reference build defined by `arch/x86/configs/x86_64_defconfig`.

- Page-table isolation uses `CONFIG_MITIGATION_PAGE_TABLE_ISOLATION`, which is `default y` in `arch/x86/Kconfig` and enabled in the reference build even though no explicit `=y` line appears in the defconfig. The older symbol `CONFIG_PAGE_TABLE_ISOLATION` is not the 7.4 name.
- Control-flow enforcement uses `CONFIG_X86_CET`, which is `def_bool n` in `arch/x86/Kconfig` and therefore not set in the reference build; the umbrella is selected indirectly by the indirect-branch-tracking option.
- User-space shadow stack support uses `CONFIG_X86_USER_SHADOW_STACK`, which is absent from `arch/x86/configs/x86_64_defconfig` and not set in the reference build; its Kconfig entry depends on `AS_WRUSS` and `X86_64` and selects `CONFIG_X86_CET`.
- Page attribute table support uses `CONFIG_X86_PAT`, which is `def_bool y` in `arch/x86/Kconfig` and enabled in the reference build.
- Five-level paging is a run-time capability gated by the LA57 CPU feature bit, not by an `X86_5LEVEL` config symbol in this tree; the kernel chooses the layout in `arch/x86/boot/compressed/pgtable_64.c`.

The general rule from Chapter 1 applies: the source tree defines capability, and the defconfig defines only the default build. A feature that is absent from the defconfig is still part of the kernel and is documented here with its exact symbol.

## 2.14 Further reading

The official documentation in the source tree provides more detail on several topics introduced here:

- `Documentation/arch/x86/x86_64/mm.rst` — the x86-64 memory map and address-space layout.
- `Documentation/arch/x86/x86_64/5level-paging.rst` — the five-level paging layout and its requirements.
- `Documentation/arch/x86/pti.rst` — page-table isolation design and command-line controls.
- `Documentation/arch/x86/pat.rst` — the page attribute table and memory-type semantics.
- `Documentation/arch/x86/tlb.rst` — TLB types and invalidation behavior.
- `Documentation/arch/x86/entry_64.rst` — the 64-bit entry conventions.
- `Documentation/arch/x86/x86_64/fred.rst` — FRED event delivery.
- `Documentation/arch/x86/shstk.rst` — user-space shadow stack support.
- `Documentation/arch/x86/boot.rst` — the boot protocol that precedes the code in `arch/x86/kernel/head64.c`.

The corresponding source directories are `arch/x86/include/asm/` for the type and constant definitions, `arch/x86/kernel/` for descriptor and boot setup, `arch/x86/mm/` for paging and page-table isolation, and `arch/x86/entry/` for system-call and event entry. Together with the worked examples above, these documents provide enough grounding to read the early-boot and fault paths in the source without guessing what the hardware is doing. When a detail in a later chapter seems surprising, the first place to check is the hardware contract established here, since that contract is what the kernel code is ultimately responding to, and it changes far less often than the policy built on top of it.
