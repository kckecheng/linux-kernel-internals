# Chapter 30: Modules and livepatch

This chapter describes how Linux 7.4 on x86_64 turns a relocatable ELF object into live kernel code, how that code is referenced and later removed, how signatures constrain the load path, how module parameters are exposed, and how the livepatch subsystem redirects function calls without a reboot, and it labels every mechanism against the reference `arch/x86/configs/x86_64_defconfig` build.

Validated against: Linux 7.4 (x86_64)

## 30.1 The problem loadable modules solve

A monolithic kernel can be built with every driver and filesystem compiled in, but that forces a single binary to carry code that most machines never use. Loadable modules are the mechanism that keeps the kernel monolithic in execution while making it modular in distribution: code is compiled as an independent relocatable object, stored on disk, and turned into running kernel text only when the capability is needed. The same mechanism lets a vendor ship a driver without rebuilding the kernel, lets a distribution ship a single generic kernel image for many hardware configurations, and lets a system administrator replace a faulty driver without relinking anything.

A loadable module is also a unit of ownership. A driver that registers a `struct device_driver` keeps a reference to its owning `struct module`, and that reference is what prevents the module from being unloaded while the driver is bound to a device. Every exported symbol a module consumes creates a similar dependency edge, and every kernel thread executing module code holds a reference. The unload path described in section 30.5 is therefore not a simple free operation: it is a proof that the module has no remaining users, expressed through reference counts and dependency lists. This is the reason the module object carries both an atomic reference count and a list of `struct module_use` edges, and why the driver model and the module loader are tightly coupled.

In Linux 7.4 the module loader is a substantial subsystem, not a thin wrapper around `dlopen()`. Loading a module means validating an ELF object, checking its signature, allocating kernel memory in several distinct classes, resolving every undefined symbol against the kernel's exported symbol tables, applying machine-level relocations, applying architecture fixups, registering the module's parameters and attributes in sysfs, running its constructor and initialization function, and finally publishing it as a live object. Unloading is the mirror image: it must prove that no other module and no kernel thread holds a reference, run the exit function, notify observers, and reclaim every byte and every list entry. The correctness of this path is a load-bearing part of kernel stability, which is why the reference build enables both module loading and module unloading.

The module subsystem is also the point where several other mechanisms meet. The driver core calls into module autoloading when a bus exports a modalias; sysfs exposes module state and parameters; kallsyms tracks module symbols for debuggers; tracing and ftrace patch module text; security modules and lockdown constrain which modules may load; and the livepatch subsystem depends on modules for its own delivery vehicle. Each of those relationships is described here only to the depth needed to understand the module path, with the owning chapter linked for the full treatment.

### 30.1.1 The problem livepatch solves

Rebooting a machine to apply a kernel fix has a cost in availability that is unacceptable for many deployments. Kernel live patching replaces the body of a running kernel function with a new implementation while the kernel continues to serve work. The 7.4 implementation does this by registering an ftrace handler on the old function and, when that function is entered, redirecting the instruction pointer to the replacement function. Because different tasks can be running different versions during a transition, the subsystem carries a per-task patch state and a consistency model that checks task stacks before declaring a transition complete.

Livepatch is delivered through a module. A patch module declares a set of objects (the kernel itself or a named module), a list of functions to replace in each object, and optional callbacks to prepare state before and after the switch. The loader marks such a module with a special flag, preserves its ELF information so that relocations can be applied to the patch code, and calls into the livepatch core at module-coming and module-going time. The patch module then calls `klp_enable_patch()` to begin the transition. This chapter covers that path from the patch declaration to the ftrace handler, but it does not duplicate the tracing internals that make ftrace itself work.

### 30.1.2 Ownership boundary

This chapter is the single owning definition for the module object format, the load and unload control flow, module signature verification, module parameters, and the livepatch patch-application path. Sibling chapters consume these definitions and link back rather than restating them.

[Chapter 3, Boot and initialization](03-boot-and-initialization.md) owns initcall ordering and the boot-time call to `do_one_initcall()`. This chapter names the point at which a module's initializer is handed to that shared mechanism and does not re-derive the initcall levels or their ordering. [Chapter 6, System calls and entry](06-system-calls-and-entry.md) owns the x86-64 syscall ABI and entry path; this chapter describes the semantics of the `init_module`, `finit_module`, and `delete_module` system calls, not how a syscall instruction reaches them.

[Chapter 23, Device model and drivers](23-device-model-and-drivers.md) owns the driver model, bus matching, and the modalias uevent that triggers module autoloading. This chapter consumes the driver names and the `struct device_driver` / `struct module` ownership link established there. [Chapter 27, Security and hardening](27-security-and-hardening.md) owns the security policy that can reject a load; this chapter names the signature check and the lockdown hook but does not restate the LSM rules. [Chapter 28, Tracing and observability](28-tracing-and-observability.md) owns ftrace, tracepoints, and the probe mechanisms; this chapter names the ftrace registration that livepatch performs and does not explain how a trace event is formatted or how a ring buffer is read.

[Chapter 29, Virtualization](29-virtualization.md) fixes the canonical names for the kernel virtualization objects and entry points — `struct kvm`, `struct kvm_vcpu`, `struct kvm_vcpu_arch`, `struct kvm_memory_slot`, `struct kvm_memslots`, `struct kvm_arch`, `struct kvm_mmu`, `kvm_vcpu_ioctl()`, `kvm_arch_vcpu_ioctl_run()`, `vcpu_run()`, `vcpu_enter_guest()`, `vmx_vcpu_run()`, `__vmx_vcpu_run()`, `svm_vcpu_run()`, and `__svm_vcpu_run()`. Those names are the concrete examples used below when discussing symbol namespaces and livepatch targets. [Chapter 31, Kernel development](31-kernel-development-and-rust.md) consumes the canonical module names fixed in section 30.11 of this chapter, so that build and tooling discussions do not invent aliases.

The negative boundary is equally important. This chapter does not explain the initcall level table, the syscall entry stub, the LSM decision procedure, or the ftrace ring buffer. It does not describe how a driver binds to a device, how a folio is allocated, or how a kernel build produces a `.ko` file in detail; the last of those is a tooling concern owned by chapter 31.

### 30.1.3 Reference configuration in one paragraph

The source of truth is the Linux 7.4 source tree and the reference configuration is `arch/x86/configs/x86_64_defconfig`. `CONFIG_MODULES=y` at `arch/x86/configs/x86_64_defconfig:55` and `CONFIG_MODULE_UNLOAD=y` at line 56 make module loading and removal active behavior in the reference build. `CONFIG_KALLSYMS` is enabled by `default y` at `init/Kconfig:1904-1911` with no literal defconfig line, and `CONFIG_KALLSYMS_ALL=y` at `arch/x86/configs/x86_64_defconfig:28`; both matter because symbol resolution and livepatch depend on the kernel symbol table. By contrast, `CONFIG_MODULE_SIG` is a defaultless bool at `kernel/module/Kconfig:252-273` and is absent from the defconfig, so signature verification is source-supported but gated off here. `CONFIG_MODULE_SIG_FORCE` depends on `MODULE_SIG` at `kernel/module/Kconfig:274-279` and is likewise not set. `CONFIG_MODULE_SIG_ALL` has `default y` at `kernel/module/Kconfig:283-288` inside `if MODULE_SIG || IMA_APPRAISE_MODSIG` (line 281), and neither option is set in the reference build, so automatic signing is not effective. `CONFIG_LIVEPATCH` is a defaultless bool at `kernel/livepatch/Kconfig:7-21` depending on `DYNAMIC_FTRACE_WITH_REGS || DYNAMIC_FTRACE_WITH_ARGS`, `MODULES`, `SYSFS`, `KALLSYMS_ALL`, `HAVE_LIVEPATCH`, and `!TRIM_UNUSED_KSYMS`. `CONFIG_HAVE_LIVEPATCH` is selected for x86_64 at `arch/x86/Kconfig:268`, but `CONFIG_FUNCTION_TRACER` is defaultless and absent at `kernel/trace/Kconfig:243-261`, so `CONFIG_DYNAMIC_FTRACE` at `kernel/trace/Kconfig:309-331` and the `WITH_REGS` (`kernel/trace/Kconfig:332-336`) and `WITH_ARGS` (`kernel/trace/Kconfig:346-350`) variants are not set; livepatch is therefore also gated off. Section 30.10 records every state with evidence.

The practical consequence is stated once here and then assumed: module loading, unloading, kallsyms, and sysfs parameters describe active reference-build behavior, while signature enforcement, livepatch, and the Live Update Orchestrator/Kexec Handover path describe what the 7.4 source implements when their options are enabled. Every claim about signing, patching, or state handover below is a claim about source-tree capability, not a claim that the reference build performs those actions.

## 30.2 Module format: a relocatable ELF object

### 30.2.1 What a `.ko` file is

A loadable module is an ELF64 relocatable object — an `ET_REL` file — produced by the same compiler and linker that build the kernel, with the final link step deferred to load time. The kernel does not parse a proprietary container. It reads the ELF header through `Elf_Ehdr`, walks the section header table through `Elf_Shdr`, and uses the section name string table to find sections by name. The x86_64 module build uses the standard 64-bit ELF structures declared in `include/uapi/linux/elf.h`, and the loader's view is the architecture-neutral `Elf_Ehdr` and `Elf_Shdr` aliases defined for 64-bit builds in `include/asm-generic/module.h`.

The reason for keeping the object relocatable is that a module cannot know, at build time, where it will be placed in kernel virtual memory or which addresses its undefined symbols will have. Those decisions are made by `layout_and_allocate()` and `apply_relocations()` in `kernel/module/main.c` at load time. A module therefore contains sections that are meant to become executable text, sections that are meant to become read-only or writable data, and metadata sections that exist only to guide the loader and are discarded after use.

The loader groups allocated sections into a small set of memory classes defined by `enum mod_mem_type` in `include/linux/module.h`: `MOD_TEXT`, `MOD_DATA`, `MOD_RODATA`, `MOD_RO_AFTER_INIT`, `MOD_INIT_TEXT`, `MOD_INIT_DATA`, and `MOD_INIT_RODATA`, terminated by `MOD_MEM_NUM_TYPES`. The four core types survive for the life of the module; the three init types hold code and data used only by the initializer and are freed after `do_init_module()` completes. This split is why a module's initialization function can be discarded without leaving a permanent executable mapping behind, and why the loader applies different page protections to different ranges.

### 30.2.2 Metadata: modinfo, vermagic, and version stamps

Every module carries a set of metadata sections generated by the build. The `MODULE_LICENSE()`, `MODULE_AUTHOR()`, `MODULE_DESCRIPTION()`, and `MODULE_VERSION()` macros in `include/linux/module.h` expand to `MODULE_INFO()` entries placed in the `.modinfo` section. The `module_version_attribute` structure in `include/linux/module.h` is used when a built-in module version attribute must be exposed through sysfs. The loader reads these attributes in `setup_modinfo()` and exposes them through `struct module_attribute` handlers; the reference build has `CONFIG_SYSFS` enabled as part of its normal configuration, so these attributes are visible under `/sys/module/<name>/`.

A second metadata section records the version magic. `VERMAGIC_STRING` in `include/linux/vermagic.h` is composed of the kernel release string plus flag fragments conditioned on the build: an SMP flag, a preemption flag, a `mod_unload` flag when `CONFIG_MODULE_UNLOAD` is enabled, a `modversions` flag when `CONFIG_MODVERSIONS` is enabled, an architecture fragment, and a layout-randomization fragment when applicable. The loader compares the module's stored vermagic with the running kernel's value in `check_modinfo()`, and a mismatch is rejected unless the caller passes `MODULE_INIT_IGNORE_VERMAGIC` to `finit_module()`. This is a coarse compatibility check: it does not prove that symbol layouts match, only that the module was built for the same kernel configuration profile.

A third metadata area is the `__versions` section, generated when symbol versioning is enabled. Each exported symbol reference in the module is accompanied by a CRC value computed from the symbol's type signature at build time. `check_version()` in `kernel/module/version.c:13` (declared in `kernel/module/internal.h:389` and called by `resolve_symbol()` at `kernel/module/main.c:1302`) compares the module's stored CRCs with the kernel's `__kcrctab` values before relocation, so a module built against a differently typed symbol is rejected rather than silently corrupting memory. In 7.4 this check is part of symbol resolution rather than a separate pre-relocation pass under the older check_export_symbol_versions() name. `resolve_symbol()` at `kernel/module/main.c:1272` consults the CRC pointer stored in `struct find_symbol_arg` and, when the symbol is GPL-only and the module is not GPL-compatible, calls `try_to_force_load()` to apply the appropriate taint or rejection.

### 30.2.3 The load descriptor

The kernel's working view of an in-flight module is `struct load_info`, declared in `kernel/module/internal.h`. It holds the module name, a pointer to the user-supplied `struct module` placed in the object, the ELF header pointer, the total length, the section header table, the section name string table, the symbol string table, and an index structure recording the section numbers of the symbol table, string table, module object, version section, modinfo section, per-CPU section, and the extended version sections. It also carries a `sig_ok` flag set by the signature checker and, under `CONFIG_MODULE_DECOMPRESS`, the page array used for a compressed module.

The descriptor is deliberately transient. Both syscall entry points build it on the stack: `init_module` fills it through `copy_module_from_user()`, while `finit_module` fills it through `init_module_from_file()` and optionally `module_decompress()`. `load_module()` owns it for the duration of the load and calls `free_copy()` on every exit path. Keeping the ELF tables out of `struct module` means the permanent object contains only resolved pointers and attributes, not the parsing scratch space.

### 30.2.4 Relocations and why x86_64 needs them

The output of the compiler is code that assumes a fixed relationship between sections. A call to a function in another translation unit is emitted as a relocation entry with a placeholder addend, and a reference to a global variable is emitted as an absolute or PC-relative placeholder. Because the module will be placed at an address chosen at load time, and because the symbols it references live at addresses chosen when the kernel was linked, those placeholders must be rewritten before execution. The relocation sections in the ELF object describe exactly which bytes to rewrite, which relocation type to apply, and which symbol supplies the addend.

On x86_64 the loader calls `apply_relocate_add()` in `arch/x86/kernel/module.c` for each relocation section. The common types are `R_X86_64_64`, which writes a 64-bit absolute address; `R_X86_64_PC32`, which writes a 32-bit displacement relative to the place field; `R_X86_64_32` and `R_X86_64_32S`, which write 32-bit absolute values with unsigned and signed overflow checks; and `R_X86_64_PLT32`, which is treated like a PC-relative branch to the resolved symbol. The overflow checks matter: a module whose code was built assuming a low address cannot be safely relocated into the high half of the kernel address space, and the loader rejects it rather than truncating the displacement.

Relocations are applied after `simplify_symbols()` has resolved the symbols, because the addend for a relocation comes from the symbol's runtime address. They are applied before `post_relocation()`, because jump-label and static-call fixups need to read the final instruction stream. The ordering in `load_module()` — `simplify_symbols()`, then `apply_relocations()`, then `post_relocation()`, then `flush_module_icache()` — is therefore a dependency chain, not a stylistic choice.

### 30.2.5 Symbol export tables in the kernel

A module resolves undefined symbols against tables linked into the kernel image. `struct kernel_symbol` in `kernel/module/internal.h` holds the symbol value (or a PC-relative offset on configurations that use `CONFIG_HAVE_ARCH_PREL32_RELOCATIONS`), the name pointer, and the namespace pointer. The linker collects these into `__start___ksymtab` / `__stop___ksymtab` for ordinary exports and into `__start___ksymtab_gpl` / `__stop___ksymtab_gpl` for GPL-only exports, with parallel CRC tables `__start___kcrctab` and `__start___kcrctab_gpl`.

`EXPORT_SYMBOL()` and `EXPORT_SYMBOL_GPL()` in `include/linux/export.h` place a symbol into the appropriate table. `EXPORT_SYMBOL_NS()` and its GPL variant add a namespace string, and `verify_module_namespace()` in `kernel/module/main.c` enforces that a module importing a namespaced symbol declares `MODULE_IMPORT_NS()` for that namespace. That is the mechanism by which a subsystem can mark an interface as intentionally narrow. The KVM entry points named in section 30.1.2 are a different case: `kvm_vcpu_ioctl()` is `static` in `virt/kvm/kvm_main.c:131` (`CONFIG_KVM` has no default at `arch/x86/kvm/Kconfig:48-50` and no defconfig line, so it is NOT SET in the reference build), and KVM's cross-file symbols use `EXPORT_SYMBOL_FOR_KVM_INTERNAL` (`include/linux/kvm_types.h:12-13`), which expands to a module-namespace-scoped export only when `KVM_SUB_MODULES` is defined and to nothing otherwise (`:16-17`).

## 30.3 Key data structures

### 30.3.1 `struct module`

`struct module` is declared at `include/linux/module.h:397`. It is the permanent kernel object for one loaded module and the anchor for every operation in this chapter. Its fields fall into several groups.

The first group is identity and lifecycle: `state` is an `enum module_state`, `list` links the module into the global `modules` list, `name[MODULE_NAME_LEN]` is the unique handle, and `mkobj` is the `struct module_kobject` that represents the module in sysfs. Under `CONFIG_STACKTRACE_BUILD_ID`, `build_id[]` carries the module's build identifier.

The second group is exported symbols: `syms`, `crcs`, and `num_syms` describe the module's own exports, while `gpl_syms`, `gpl_crcs`, and `num_gpl_syms` describe its GPL-only exports. `using_gplonly_symbols` records that the module consumed a GPL-only export. Under `CONFIG_MODULE_SIG`, the `sig_ok` boolean records that the signature check passed; this field does not exist in the reference build because `CONFIG_MODULE_SIG` is not set.

The third group is parameters and attributes: `kp` points to the module's `struct kernel_param` array, `num_kp` is its length, and `param_lock` serializes parameter access when `CONFIG_SYSFS` is enabled. `modinfo_attrs`, `version`, and `srcversion` carry the metadata described in section 30.2.2.

The fourth group is executable state: `init` is the initializer function pointer, `mem[MOD_MEM_NUM_TYPES]` is the array of `struct module_memory` mappings introduced in section 30.2.1, and `arch` holds architecture-specific fields. `extable` points to the exception table, `taints` carries module taint bits, and under `CONFIG_KALLSYMS` the `kallsyms` pointer is RCU-protected and switched from the init copy to `core_kallsyms` once initialization finishes. `percpu` and `percpu_size` describe per-CPU allocation under `CONFIG_SMP`.

The final group is cross-subsystem hooks. Fields guarded by `CONFIG_TRACEPOINTS`, `CONFIG_JUMP_LABEL`, `CONFIG_KPROBES`, `CONFIG_DYNAMIC_FTRACE`, and other config options hold the metadata that those subsystems need. Under `CONFIG_LIVEPATCH`, the fields `klp`, `klp_alive`, and `klp_info` mark a livepatch module and preserve its ELF information; these fields are absent from the reference build.

### 30.3.2 `enum module_state`

`enum module_state` at `include/linux/module.h:306` has four values. `MODULE_STATE_UNFORMED` means the object is allocated but not safe to use. `MODULE_STATE_COMING` means the object is fully formed and running its initializer. `MODULE_STATE_LIVE` is the normal steady state. `MODULE_STATE_GOING` means the module is being removed or its initialization failed.

The state is not merely informational. `add_unformed_module()` sets `MODULE_STATE_UNFORMED` and links the object into the module list, which reserves the name and prevents a duplicate load. `complete_formation()` sets `MODULE_STATE_COMING` under `module_mutex`, which makes the module visible to kallsyms while keeping `strong_try_module_get()` from succeeding. `do_init_module()` sets `MODULE_STATE_LIVE` on success and `MODULE_STATE_GOING` on failure. `try_stop_module()` sets `MODULE_STATE_GOING` on unload. `free_module()` sets `MODULE_STATE_UNFORMED` again before unlinking, so that kallsyms walkers cannot observe a half-destroyed object.

### 30.3.3 Usage links and parameters

`struct module_use` in `kernel/module/internal.h` records a dependency edge between two modules. It has `source_list` and `target_list` list heads plus `source` and `target` pointers: the source uses the target. `add_module_usage()` creates the edge, `already_uses()` prevents duplicates, and `module_unload_free()` removes every edge on unload. `module_refcount()` in `kernel/module/main.c` reports the atomic reference count minus a base value, and `module_put()` and `__module_get()` adjust it.

`struct kernel_param` in `include/linux/moduleparam.h` holds a parameter's `name`, owning `module`, `ops` pointer, permission bits, level, flags, and a union that points to the value, a string descriptor, or an array descriptor. `struct kernel_param_ops` supplies the `set`, `get`, and `free` callbacks. `struct kparam_array` describes an array parameter with its stride, number of elements, and element ops. The `module_param()` family of macros in `include/linux/moduleparam.h` declares these objects in the module's parameter section, and `parse_args()` in `kernel/params.c` walks them at load time.

### 30.3.4 Livepatch structures

`struct klp_func` at `include/linux/livepatch.h:58` describes one function replacement. Its external fields are `old_name`, the name of the function to replace; `new_func`, the replacement's address; and `old_sympos`, an optional ordinal for resolving duplicate symbol names. Its internal fields include the resolved `old_func`, a `kobject`, list nodes, the old and new sizes, and the `nop`, `patched`, and `transition` flags. The flag combination encodes the transition state: a function with `patched=1` and `transition=0` is visible to all tasks, while `patched=1` and `transition=1` may be visible to only some tasks.

`struct klp_object` at `include/linux/livepatch.h:97` groups functions for one patch target. Its external fields are `name`, the module name or `NULL` for the kernel itself; `funcs`, the null-terminated function array; and `callbacks`, the pre/post callbacks. Its internal fields include a `kobject`, the dynamic `func_list`, the resolved `mod` pointer, and the `patched` flag.

`struct klp_state` at `include/linux/livepatch.h:119` carries a subsystem-defined `id`, `version`, and `data` pointer for patches that must update non-code state.

`struct klp_patch` at `include/linux/livepatch.h:139` is the top-level descriptor. Its external fields are `mod`, the patch module; `objs`, the object array; `states`, the state array; and `replace`, a flag requesting that all actively used patches be replaced. Its internal fields include the global `list` node, a `kobject`, the dynamic `obj_list`, the `enabled` and `forced` flags, a `free_work` work item, and a `finish` completion. The `klp_for_each_object_static()` and `klp_for_each_func_static()` macros walk the caller-supplied arrays, while `klp_for_each_object()` and `klp_for_each_func()` walk the dynamic lists built during initialization.

`struct klp_ops` in `kernel/livepatch/patch.h` ties a set of replacement functions to one ftrace registration. A single `ftrace_ops` is shared by all replacements of the same old function, and the `func_stack` list orders them so that the entry at the front wins. This is what makes switching between function versions instantaneous: pushing or popping a list entry changes which function the handler selects without re-registering ftrace.

### 30.3.5 Structure relationships

```mermaid
classDiagram
    class module {
        +enum module_state state
        +char name[]
        +struct module_kobject mkobj
        +struct kernel_param *kp
        +struct module_memory mem[]
        +init_fn init
    }
    class load_info {
        +Elf_Ehdr *hdr
        +Elf_Shdr *sechdrs
        +char *secstrings
        +bool sig_ok
    }
    class module_use {
        +struct module *source
        +struct module *target
    }
    class kernel_param {
        +const char *name
        +const struct kernel_param_ops *ops
    }
    class klp_patch {
        +struct module *mod
        +struct klp_object *objs
        +struct klp_state *states
        +bool replace
    }
    class klp_object {
        +const char *name
        +struct klp_func *funcs
        +struct klp_callbacks callbacks
    }
    class klp_func {
        +const char *old_name
        +void *new_func
        +void *old_func
    }
    class klp_ops {
        +struct list_head func_stack
        +struct ftrace_ops fops
    }
    module "1" --> "0..*" module_use : source
    module "1" --> "0..*" kernel_param : owns
    load_info "1" --> "1" module : builds
    klp_patch "1" --> "1" module : mod
    klp_patch "1" --> "1..*" klp_object : objs
    klp_object "1" --> "1..*" klp_func : funcs
    klp_ops "1" --> "1..*" klp_func : func_stack
```

## 30.4 Loading a module

### 30.4.1 The two entry points

The reference build exposes two system calls for loading. `init_module` takes a user buffer containing the complete ELF image and a string of module arguments; `finit_module` takes a file descriptor, which lets the kernel read the image directly from a file and, optionally, decompress it. Both begin with `may_init_module()`, which rejects the request when modules have been disabled, and both converge on `load_module()`.

`init_module` is declared as `SYSCALL_DEFINE3(init_module, void __user *, umod, unsigned long, len, const char __user *, uargs)` at `kernel/module/main.c:3670`. It zeroes a `struct load_info`, calls `copy_module_from_user()` to move the image into kernel memory, and invokes `load_module(&info, uargs, 0)`. The copy is necessary because the loader repeatedly reads ELF headers and strings; user memory cannot be trusted to remain stable or mapped during that process.

`finit_module` is declared at `kernel/module/main.c:3835`. It validates the flag bits against `MODULE_INIT_IGNORE_MODVERSIONS`, `MODULE_INIT_IGNORE_VERMAGIC`, and `MODULE_INIT_COMPRESSED_FILE`, resolves the descriptor with `CLASS(fd, f)(fd)`, and calls `idempotent_init_module()`. That helper uses an `idempotent` object keyed by the file inode so that two threads loading the same file concurrently do not both enter the loader: the winner runs `init_module_from_file()` and the loser waits on a completion for the winner's result. `init_module_from_file()` at `kernel/module/main.c:3777` uses `kernel_read_file()` with `READING_MODULE`, then either calls `module_decompress()` or stores the buffer directly in `info.hdr` and `info.len`.

Idempotence matters because the loader reserves the module name early. Without it, a racing pair of loads could produce confusing duplicate-name failures rather than one shared result. The idempotent table is removed as soon as the winning load completes, so the file descriptor still behaves normally for later, independent loads.

### 30.4.2 Signature check first

`load_module()` begins with `module_sig_check()` at `kernel/module/signing.c:70` (called at `kernel/module/main.c:3472`). The comment at `kernel/module/main.c:3461-3466` explains the ordering: the signature check needs only the total length, not the section table, so performing it first minimizes the chance that a corrupt ELF object causes trouble before the signature is verified. On success the checker also strips the trailing signature from `info->len`, so all subsequent length checks operate on the ELF image alone.

The checker looks for the `MODULE_SIGNATURE_MARKER` marker at the end of the image. When the marker is present and the image has not been mangled by the ignore flags, `mod_verify_sig()` copies the trailing `struct module_signature`, validates its format with `mod_check_sig()`, subtracts the signature and marker lengths from `info->len`, and calls `verify_pkcs7_signature()` with the secondary keyring and the `VERIFYING_MODULE_SIGNATURE` purpose. A successful verification sets `info->sig_ok = true`.

When no marker is found, or verification fails with `-ENODATA`, `-ENOPKG`, or `-ENOKEY`, the checker classifies the reason and consults `is_module_sig_enforced()`. That function returns the `sig_enforce` boolean declared at `kernel/module/signing.c:22-23`, initialized from `CONFIG_MODULE_SIG_FORCE` and changeable through the `sig_enforce` module parameter. If enforcement is on, the load is rejected with `-EKEYREJECTED`; otherwise the checker calls `security_locked_down(LOCKDOWN_MODULE_SIGNATURE)`, which is the handoff to the security policy owned by chapter 27. All other errors — including out-of-memory and unparseable signatures — are fatal even without enforcement. In the reference build `CONFIG_MODULE_SIG` is not set, so `kernel/module/signing.c` is not compiled (`obj-$(CONFIG_MODULE_SIG) += signing.o` at `kernel/module/Makefile:15`): `module_sig_check()` is instead the inline stub returning 0 at `kernel/module/internal.h:342-345`, and neither the signature check nor the lockdown gate runs.

### 30.4.3 ELF validation and early checks

After the signature step, `elf_validity_cache_copy()` validates the ELF header and caches the section header table and section name string table. This is a family of helpers in `kernel/module/main.c`: `elf_validity_ehdr()` checks the magic, class, data encoding, and section-header geometry; `elf_validity_cache_sechdrs()` bounds the section table; `elf_validity_cache_secstrings()` bounds the section name table; `elf_validity_cache_index_info()` and the other `elf_validity_cache_index_*()` helpers locate the symbol, string, module, version, and modinfo sections; and `elf_validity_cache_strtab()` checks the symbol string table. Splitting validation this way lets each check run against already-validated lengths.

`early_mod_check()` then compares the module's name and version metadata against the running kernel before any memory is committed. `check_modinfo()` verifies the vermagic string and, through `module_license_taint_check()` and `struct find_symbol_arg`, the license declared by `MODULE_LICENSE()`. `blacklisted()` consults the `blacklist` parameter for modules that must never autoload. A failure here exits to `free_copy`, and no module object has been allocated yet.

### 30.4.4 Layout, allocation, and registration

`layout_and_allocate()` at `kernel/module/main.c:2970` finishes the ELF analysis and calls `module_memory_alloc()` for each `mod_mem_type` that has sections. The architecture hook `module_frob_arch_sections()` gets a chance to adjust section flags before layout, and `layout_sections()` / `__layout_sections()` assign each section to a memory class. The result is a `struct module` whose `mem[]` array holds the allocated ranges.

`add_unformed_module()` at `kernel/module/main.c:3316` sets `MODULE_STATE_UNFORMED`, takes `module_mutex`, calls `module_patient_check_exists()` to reject a duplicate name, updates the module bounds with `mod_update_bounds()`, and links the object with `list_add_rcu(&mod->list, &modules)` and `mod_tree_insert(mod)`. From this instant the module is visible to kallsyms and to the module list, but it is not yet executable. The function then calls `module_augment_kernel_taints()` and `percpu_modalloc()` and initializes the unload bookkeeping with `module_unload_init()`.

`find_module_sections()` locates the optional sections for exception tables, tracepoints, ftrace callsites, static call sites, BTF, jump labels, and other features. `setup_modinfo()` publishes the modinfo attributes. `check_version()` at `kernel/module/version.c:13`, called from `resolve_symbol()` during symbol resolution as described in section 30.2.2, validates the CRCs.

The allocation performed by `module_memory_alloc()` is deliberately split by memory class. Text and read-only data are placed in executable and non-writable ranges, writable data in separate ranges, and read-only-after-init data in its own range so that it can be made read-only after the initializer finishes. The architecture hook `module_frob_arch_sections()` runs before layout so that x86_64 can adjust section flags, and `module_enable_rodata_ro()`, `module_enable_data_nx()`, and `module_enable_text_rox()` apply the final protections in `complete_formation()`. This is the strict read-only / non-executable policy that prevents a loaded module from leaving writable executable memory behind. The init variants of the memory classes are allocated with the same split but are released after initialization, which is why the kernel text footprint of a loaded module can shrink after `do_init_module()` returns.

The module tree maintained by `mod_tree_insert()` and `mod_tree_remove_init()` is the lookup structure that maps an address to its owning module. It is used when an exception or a probe address must be attributed to a module, and it must be updated in step with the state transitions: the init ranges are removed only after the RCU-protected kallsyms switch in `do_init_module()`, so that a concurrent kallsyms walker never sees a range that has already been freed.

### 30.4.5 Symbol resolution and relocations

`simplify_symbols()` at `kernel/module/main.c:1541` walks the module's symbol table and converts each undefined symbol's `st_value` into a pointer to the resolved kernel or module symbol. It relies on `resolve_symbol()` at `kernel/module/main.c:1272`, which calls `find_symbol()` through `find_exported_symbol_in_section()`, passes the CRC to `check_version()`, and enforces namespace and GPL restrictions through `verify_module_namespace()` and `try_to_force_load()`. SHN_ABS symbols are adjusted by the load address, and common symbols are allocated from the module's data section.

`apply_relocations()` at `kernel/module/main.c:1619` then walks the relocation sections and applies the architecture-specific relocation types. On x86_64 this is the `apply_relocate_add()` implementation in `arch/x86/kernel/module.c`, which handles `R_X86_64_64`, `R_X86_64_PC32`, `R_X86_64_32`, `R_X86_64_32S`, and `R_X86_64_PLT32`. The result is code whose references point at the real runtime addresses of kernel and module symbols. `post_relocation()` performs the architecture finalization hook `module_finalize()`, applies jump-label and static-call fixups, and copies the exception table. `flush_module_icache()` then makes the written instructions visible to the instruction stream.

### 30.4.6 Formation, parameters, and publication

`complete_formation()` at `kernel/module/main.c:3337` runs the final integrity checks under `module_mutex`: `verify_exported_symbols()` rejects duplicate export names, `module_bug_finalize()` and `module_cfi_finalize()` install bug and CFI metadata, and `module_enable_rodata_ro()`, `module_enable_data_nx()`, and `module_enable_text_rox()` apply the final page protections. It then sets `MODULE_STATE_COMING`. `prepare_coming_module()` at `kernel/module/main.c:3378` calls `ftrace_module_enable()`, `klp_module_coming()`, and the `MODULE_STATE_COMING` notifier chain, so that tracing and livepatch see the module before its initializer runs.

Parameter parsing happens next. `parse_args()` walks the `mod->kp` array built from the module's parameter section, applying the values in `mod->args` and warning about parameters after `--` through `unknown_module_param_cb()`. `mod_sysfs_setup()` in `kernel/module/sysfs.c` then publishes the module directory, its attributes, and the parameter files through `module_param_sysfs_setup()`. For a livepatch module, `copy_module_elf()` preserves the ELF header, section table, and section string table in `mod->klp_info` so that the patch core can apply relocations later; this path is compiled only under `CONFIG_LIVEPATCH`. `free_copy()` releases the temporary ELF image, and `trace_module_load()` emits the load trace event before control reaches `do_init_module()`.

### 30.4.7 Running the initializer

`do_init_module()` at `kernel/module/main.c:3104` is the point where a module becomes executable. It allocates a `struct mod_initfree` record, calls `do_mod_ctors()` to run C++-style constructors, and hands the initializer to `do_one_initcall(mod->init)`. The initcall machinery is owned by chapter 03; what matters here is the contract: a negative return value fails the load, a positive value is treated as a suspicious but non-fatal result with a warning, and the driver-model convention is zero on success.

On success `do_init_module()` sets `MODULE_STATE_LIVE`, calls the `MODULE_STATE_LIVE` notifier chain, and emits the module `KOBJ_ADD` uevent only after the initializer has finished. It waits for asynchronous work with `async_synchronize_full()` unless the module requested async probing. It then frees the init memory: `ftrace_free_mem()` removes the ftrace metadata, `module_put()` drops the load-time reference, `trim_init_extable()` trims the exception table, and the RCU-protected `mod->kallsyms` pointer is switched to `core_kallsyms`. `module_enable_rodata_ro_after_init()` tightens read-only-after-init data, `mod_tree_remove_init()` removes the init ranges from the module tree, and the three init memory types are cleared. The actual `execmem_free()` work is deferred to `do_free_init()` on a workqueue because kallsyms walkers may still hold an RCU reference; `flush_module_init_free_work()` exists for code that must wait for that cleanup.

On failure, the `fail` path sets `MODULE_STATE_GOING`, calls `synchronize_rcu()`, drops the reference, runs the notifier chain and `klp_module_going()`, calls `ftrace_release_mod()`, and invokes `free_module()` before waking `module_wq`.

### 30.4.8 Module load and unload state diagram

```mermaid
stateDiagram-v2
    [*] --> UNFORMED: add_unformed_module() links object
    UNFORMED --> COMING: complete_formation() sets state
    COMING --> LIVE: do_init_module() init succeeds
    COMING --> GOING: init fails, do_init_module() fail path
    LIVE --> GOING: try_stop_module() during delete_module()
    GOING --> UNFORMED: free_module() starts teardown
    UNFORMED --> [*]: list_del_rcu() and free_mod_mem()
```

The diagram reflects the actual assignments in `kernel/module/main.c`: `MODULE_STATE_UNFORMED` is set by `add_unformed_module()` and again by `free_module()`, `MODULE_STATE_COMING` by `complete_formation()`, `MODULE_STATE_LIVE` by the success path of `do_init_module()`, and `MODULE_STATE_GOING` by its failure path and by `try_stop_module()`. An early error before `add_unformed_module()` frees the copy without ever creating a module object, so it never enters this state machine.

### 30.4.9 Autoloading and request paths

Most module loads in a running system are not initiated by an administrator calling `init_module` directly. The driver core exports a modalias in a uevent, as described in chapter 23; user-space hotplug software maps that alias to a module name through the dependency index generated at build time; and a loader process calls `finit_module()` on the corresponding file. Inside the kernel, the complementary path is `request_module()`, which asks user space to load a named module through the helper configured in `modprobe_path`. `call_modprobe()` in `kernel/module/kmod.c` runs the helper through `call_usermodehelper_*` and waits for completion.

`request_module()` is used when a subsystem needs a facility that may live in a module — for example, a filesystem type or a crypto algorithm. It is deliberately a call into user space rather than an in-kernel loader: the policy about which module to load, from which directory, with which dependencies, belongs in the module tooling, not in the kernel. The kernel's responsibility ends at starting the helper and, in the `finit_module` path, validating the image it hands back. The idempotent load described in section 30.4.1 is what keeps the user-space path safe when several threads request the same module at once.

## 30.5 Unloading a module

### 30.5.1 The delete path

`delete_module` is a two-argument system call declared at `kernel/module/main.c:816`. It requires `CAP_SYS_MODULE` and checks `modules_disabled` before doing anything else. It copies the name from user space, logs the operation with `audit_log_kern_module()`, and takes `module_mutex` interruptibly. `find_module()` looks up the object; a missing name yields `-ENOENT`.

The function then enforces three safety conditions. If `source_list` is not empty, other modules still depend on this one and the request fails with `-EWOULDBLOCK`; dependents must be removed first. If the state is not `MODULE_STATE_LIVE`, the module is already initializing or dying and the request fails with `-EBUSY`. If the module has an `init` function but no `exit` function, it is not removable unless the caller requests a forced unload. `try_force_unload()` at `kernel/module/main.c:755` treats `O_TRUNC` in the syscall flags as that request and adds the `TAINT_FORCED_RMMOD` taint; when `CONFIG_MODULE_FORCE_UNLOAD` is not enabled, the alternative implementation always returns zero and no force is possible.

`try_stop_module()` at `kernel/module/main.c:784` calls `try_release_module_ref()` to subtract the load-time `MODULE_REF_BASE` from the atomic reference count. A nonzero result means somebody is still using the module; unless forcing was requested, the call returns `-EWOULDBLOCK`. On a clean result the state is set to `MODULE_STATE_GOING`. The mutex is released before running the exit function, because that function may sleep and may call back into module code.

### 30.5.2 Exit, notification, and reclamation

With no references remaining, `delete_module()` calls `mod->exit()` if it exists, invokes the `MODULE_STATE_GOING` notifier chain, calls `klp_module_going()`, and releases ftrace state with `ftrace_release_mod()`. `async_synchronize_full()` waits for any asynchronous work started by the driver. The name and taints of the last unloaded module are stored in `last_unloaded_module` for diagnostics, and `free_module()` performs the destruction.

`free_module()` at `kernel/module/main.c:1429` is the mirror of the load path. It calls `trace_module_free()`, `codetag_unload_module()`, and `mod_sysfs_teardown()` to remove the user-visible interfaces. Under `module_mutex` it sets `MODULE_STATE_UNFORMED` while leaving the object in the list, so that a concurrent load cannot recreate the same name during teardown. It calls `module_arch_cleanup()`, `module_unload_free()` to remove every `struct module_use` edge, `module_destroy_params()` at `kernel/params.c:989` (called at `kernel/module/main.c:1452`) to release parameter memory, replacing the older destroy_params() helper, and `free_module_elf()` for a livepatch module. It then unlinks with `list_del_rcu()`, removes the module tree ranges, cleans up the bug list, calls `synchronize_rcu()` before releasing the list nodes, and finally frees the arguments, per-CPU area, and all `mem[]` ranges through `free_mod_mem()`.

The reference build has `CONFIG_MODULE_UNLOAD=y`, so this path is active. Without it, `delete_module` still exists but `try_force_unload()` and the unload bookkeeping are compiled differently, and a module with an initializer cannot be removed; the vermagic string records the difference with the `mod_unload` fragment described in section 30.2.2.

### 30.5.3 Races and the module mutex

The apparent simplicity of `delete_module()` hides a careful locking protocol. `module_mutex` serializes the lookup, the dependency check, the state check, and the transition to `MODULE_STATE_GOING`, so two concurrent unloads cannot both pass the checks. The exit function is called after releasing the mutex because it may sleep, call `request_module()`, or interact with the driver core. That release creates a window in which a new load could observe the `MODULE_STATE_GOING` object; the object is deliberately left in the module list until `free_module()` unlinks it, which makes the name reservation outlive the exit function. `module_patient_check_exists()` on the loading side sees the still-linked object and refuses to create a duplicate.

The reference count itself is guarded by atomics rather than the mutex. `MODULE_REF_BASE` is added at load time so that a module with no users has a positive count; `try_release_module_ref()` subtracts that base and fails if any real user remains. `module_put()` and `__module_get()` operate on the same counter from driver and symbol users. The `wake_up_all(&module_wq)` at the end of both `delete_module()` and the failure path of `do_init_module()` releases threads that are waiting in `add_unformed_module()` for a name to become free.

## 30.6 Module signing

### 30.6.1 What signing changes

Signature verification is a build- and load-time integrity check. When `CONFIG_MODULE_SIG` is enabled, the build appends a PKCS#7 signature and a marker to each module, and the loader verifies that signature against a keyring before parsing any section. A valid signature sets `sig_ok` in `struct load_info` and ultimately in `struct module`; an unsigned or untrusted module is either rejected or tainted, depending on enforcement. The authoritative design document is `Documentation/admin-guide/module-signing.rst`.

The reference build does not enable this capability. `CONFIG_MODULE_SIG` is a defaultless bool at `kernel/module/Kconfig:252-273` with no defconfig line; `CONFIG_MODULE_SIG_FORCE` depends on it at `kernel/module/Kconfig:274-279` and is also not set; and `CONFIG_MODULE_SIG_ALL` has `default y` at `kernel/module/Kconfig:283-288` inside `if MODULE_SIG || IMA_APPRAISE_MODSIG` (line 281), neither branch of which is set here. The practical consequence is that no module is signed by the reference build, no signature is checked, and no signature-related taint arises. Everything in the following paragraphs describes what the source implements when the options are enabled.

### 30.6.2 Verification mechanics

`module_sig_check()` in `kernel/module/signing.c:70` is the first step of `load_module()`. It looks for the marker `MODULE_SIGNATURE_MARKER` at the end of the image; the marker is declared at `include/uapi/linux/module_signature.h:15`. `mod_verify_sig()` parses `struct module_signature` from the trailing bytes, calls `mod_check_sig()` to validate the format, truncates `info->len` past the signature, and calls `verify_pkcs7_signature()` with `VERIFY_USE_SECONDARY_KEYRING` and `VERIFYING_MODULE_SIGNATURE`. The secondary keyring is populated from the system trusted keys and any keys explicitly enrolled at runtime, which is why module signing and the trusted-key infrastructure are naturally paired.

The `sig_enforce` parameter at `kernel/module/signing.c:22-23` is initialized from `CONFIG_MODULE_SIG_FORCE` but can be changed at runtime, and `is_module_sig_enforced()` exposes it to other subsystems. When enforcement is off, the three recoverable errors — unsigned module, unsupported crypto, unavailable key — are allowed with a warning and subject to the lockdown check; all other errors are fatal. When `CONFIG_MODULE_SIG_FORCE` is enabled, the same errors are rejected with `-EKEYREJECTED`. `set_module_sig_enforced()` lets a security policy raise enforcement at runtime, which is how an LSM can turn a warning-only configuration into a strict one without rebuilding.

### 30.6.3 Interaction with taint and lockdown

A module that uses a GPL-only symbol without an appropriate license is marked tainted by `try_to_force_load()` in `kernel/module/main.c`. Signature failures are a separate axis: historically an unsigned module taints the kernel, but the modern path delegates the decision to `security_locked_down(LOCKDOWN_MODULE_SIGNATURE)` so that the security policy can be stricter than the default. That call is the only point where this chapter touches signature policy; the LSM framework and its policy language belong to chapter 27.

`CONFIG_MODULE_SIG` also changes `struct module`: the `sig_ok` boolean exists only under that option, as shown in section 30.3.1. This is a good example of a config-dependent field that must not be assumed present when reading the reference build's data structures.

## 30.7 Module parameters

### 30.7.1 Declaration

Module parameters let a loader pass values to a module without recompiling it. The macros `module_param()`, `module_param_array()`, `module_param_cb()`, and their read-only variants are defined in `include/linux/moduleparam.h`. Each macro declares a `struct kernel_param` in a dedicated linker section and defines the static storage for the value. The `kernel_param` structure holds the name, the owning module pointer, an operations vector, permission bits, a level, flags, and a union that addresses a scalar, a string, or an array. The operations vector `struct kernel_param_ops` supplies `set`, `get`, and `free` callbacks; the common types have default implementations in `kernel/params.c`, such as `param_set_bool()` and `param_get_bool()`.

Parameters can be given at load time through the argument string passed to `init_module` or `finit_module`, and they can be read or changed at runtime through files created under `/sys/module/<name>/parameters/`. The permission argument of `module_param()` controls whether the file is writable. `module_param_cb()` lets a driver define arbitrary behavior on a write, which is how a parameter can trigger a reconfiguration instead of merely updating a variable.

### 30.7.2 Parsing at load time

`load_module()` copies the user argument string into `mod->args` with `strndup_user()`. It then calls `parse_args()` with the module's `kp` array and `num_kp` count, a numeric range of `-32768` to `32767` for array indices, the module as the argument to callbacks, and `unknown_module_param_cb()` as the handler for names that do not match any declared parameter. The default callback warns about unknown parameters, so a typo in a load argument is visible in the kernel log but does not fail the load. A return value from `parse_args()` that points past the argument string indicates parameters after `--`, which are ignored with a warning.

`parse_args()` and its helper `parse_one()` in `kernel/params.c` parse the `name=value` pairs, use the parameter's `ops->set()` to convert the value, and handle arrays through `struct kparam_array`. The same parser is used for kernel command-line parameters, which is why the semantics of `module_param()` and `core_param()` are consistent.

### 30.7.3 Runtime access through sysfs

`mod_sysfs_setup()` calls `module_param_sysfs_setup()` in `kernel/params.c` to create the parameter directory and one attribute per `struct kernel_param`. The `module_param_attrs` structure in `kernel/params.c` groups the attributes with their sysfs directory and owner module. Reads go through `ops->get()` and writes through `ops->set()`, with `param_lock` in `struct module` serializing access when `CONFIG_SYSFS` is enabled. `module_destroy_params()` at `kernel/params.c:989` releases the attributes on unload.

This is a genuine reference-build behavior: `CONFIG_MODULES=y` and the normal sysfs configuration are enabled, so parameter files are present for built-in modules and for modules loaded at runtime. It is also the point where module parameters interact with the driver model: a driver parameter changed through sysfs can influence how the driver binds to devices, but the binding algorithm itself remains owned by chapter 23.

## 30.8 Livepatch basics

### 30.8.1 Scope and gating

Live patching replaces the implementation of a running kernel function with a new one while the system stays up. The subsystem lives in `kernel/livepatch/` and its public declarations are in `include/linux/livepatch.h`. The reference build does not enable it: `CONFIG_LIVEPATCH` is a defaultless bool at `kernel/livepatch/Kconfig:7-21` with no defconfig line, and its dependency chain is not satisfied. Although `CONFIG_HAVE_LIVEPATCH` is selected for x86_64 at `arch/x86/Kconfig:268`, the ftrace prerequisites `DYNAMIC_FTRACE_WITH_REGS` (`kernel/trace/Kconfig:332-336`) and `DYNAMIC_FTRACE_WITH_ARGS` (`kernel/trace/Kconfig:346-350`) are not set because `CONFIG_FUNCTION_TRACER` is defaultless and absent at `kernel/trace/Kconfig:243-261`, and `CONFIG_DYNAMIC_FTRACE` at `kernel/trace/Kconfig:309-331` therefore follows. The code is present and maintained in the 7.4 tree, but no patch can be enabled in the reference kernel.

This section describes what the source implements when `CONFIG_LIVEPATCH=y`. It uses the module loader as the delivery path, because a patch module contains the replacement functions and the descriptor that names the targets. It does not re-derive how ftrace registers a probe or how a task is switched at a kernel exit point; those mechanisms belong to chapter 28 and chapter 04 respectively.

### 30.8.2 The enable path, not a register path

A patch module declares a static `struct klp_patch` and, from its initializer, calls `klp_enable_patch()`. There is no "register patch" step in 7.4: the enable call performs validation, initialization, and patch application as one operation. Readers who encounter the older name in external documentation should ignore it; the 7.4 symbol is `klp_enable_patch()` at `kernel/livepatch/core.c:1134`, declared at `include/linux/livepatch.h:176`. Its internal workhorse is `__klp_enable_patch()` at `kernel/livepatch/core.c:1047`.

`klp_enable_patch()` first validates its arguments: the patch pointer, the patch module, and the object array must all be non-null, and every object in the static array must have a function list. It then checks `is_livepatch_module(patch->mod)`, which succeeds only when the loader recognized the module as a livepatch module, and `klp_initialized()`, which ensures the core has been set up. A warning is emitted via `klp_have_reliable_stack()` when the architecture cannot guarantee a reliable stack check; x86_64 with frame pointers provides one, but the core remains defensive. Under `klp_mutex` the function checks `klp_is_patch_compatible()` against already installed patches, takes a module reference with `try_module_get()`, calls `klp_init_patch_early()` and `klp_init_patch()`, and finally calls `__klp_enable_patch()`. Any error unwinds through `klp_free_patch_start()` and `klp_free_patch_finish()`.

`klp_init_patch()` at `kernel/livepatch/core.c:989` builds the dynamic view of the patch. It adds the patch kobject with `kobject_add()`, adds NOP functions with `klp_add_nops()` when `patch->replace` is set, and calls `klp_init_object()` for each object. `klp_init_object()` adds the object kobject, initializes each function with `klp_init_func()`, resolves target symbols with `klp_find_object_symbol()`, and, once the target module is loaded, calls `klp_init_object_loaded()` to apply relocations through `klp_apply_object_relocs()` and `klp_write_object_relocs()`. NOP functions let a replacement patch revert to original code. The module's preserved ELF information in `mod->klp_info` is what makes those relocations possible; this is the reason the loader calls `copy_module_elf()` during module formation.

### 30.8.3 Applying the patch

`__klp_enable_patch()` is the point where code actually changes. It rejects a second concurrent transition with `-EBUSY` when `klp_transition_patch` is non-null, initializes the transition to `KLP_TRANSITION_PATCHED` with `klp_init_transition()`, and issues `smp_wmb()` to order the function transition flags before the ftrace handler registration. It then walks the dynamic object list with `klp_for_each_object()`, skips objects whose target module is not loaded, calls `klp_pre_patch_callback()` for each object, and calls `klp_patch_object()` to install the replacements. On success it calls `klp_start_transition()`, sets `patch->enabled = true`, and attempts completion with `klp_try_complete_transition()`. On failure it calls `klp_cancel_transition()`.

`klp_patch_object()` in `kernel/livepatch/patch.c` iterates the object's functions and calls `klp_patch_func()` on each. `klp_patch_func()` finds or creates a `struct klp_ops` for the old function. When none exists, it obtains the ftrace location with `ftrace_location()`, allocates `struct klp_ops`, sets `ops->fops.func = klp_ftrace_handler`, chooses flags that include `FTRACE_OPS_FL_DYNAMIC`, `FTRACE_OPS_FL_IPMODIFY`, and `FTRACE_OPS_FL_PERMANENT`, pushes the function onto `ops->func_stack`, calls `ftrace_set_filter_ip()` to filter on the single old function, and calls `register_ftrace_function()`. When a `klp_ops` already exists — because an earlier patch targeted the same function — the new function is simply pushed onto the stack. `func->patched` is set to true.

`klp_ftrace_handler()` in `kernel/livepatch/patch.c` is the hot path. It takes the ftrace recursion lock, reads the first entry of `ops->func_stack` with `list_first_or_null_rcu()`, and applies a read barrier paired with the write barrier in `__klp_enable_patch()`. If the top function is in transition, the handler reads the current task's `patch_state` and, when that state is `KLP_TRANSITION_UNPATCHED`, walks to the next entry on the stack, falling back to the original function when the stack is exhausted. A NOP function leaves the instruction pointer untouched. Otherwise `ftrace_regs_set_instruction_pointer()` replaces the return address with `func->new_func`, so the replacement runs when the traced function returns from the handler. The handler is `notrace` and uses RCU-safe list access because it can run in contexts where ordinary locking is unavailable.

### 30.8.4 The consistency model

A transition is not complete when the ftrace handlers are installed. Tasks may be sleeping inside an old function, holding a lock that the replacement expects to be in a different state, or executing code that cannot be safely switched. The consistency model in `kernel/livepatch/transition.c` handles this by giving each task a `patch_state` and marking tasks with `TIF_PATCH_PENDING` when they must update it.

`klp_init_transition()` at `kernel/livepatch/transition.c:552` sets the global `klp_transition_patch`, records the target state in `klp_target_state`, initializes every task's `patch_state` to the opposite state, and sets each `func->transition` flag. `klp_start_transition()` at `kernel/livepatch/transition.c:509` walks every process and thread under `tasklist_lock` and every idle task, setting `TIF_PATCH_PENDING` where the task's state differs from the target, then enables rescheduling and resets the signal counter. The flag is the mechanism that makes a task switch patch state when it next returns to user space or passes a kernel switch point.

`klp_try_complete_transition()` at `kernel/livepatch/transition.c:430` drives the transition forward. It walks the tasks, calls `klp_check_stack()` to verify that no old function remains on a task's stack, and uses `klp_check_and_switch_task()` and `klp_try_switch_task()` to move tasks to the target state. When a task refuses to switch, `klp_send_signals()` sends a signal after a timeout so that user space can cooperate. When all tasks are consistent, `klp_complete_transition()` finalizes the state, switches the function stacks, clears `klp_transition_patch` and `klp_target_state`, and wakes anyone waiting on the patch's `finish` completion. `klp_synchronize_transition()` provides the RCU-style barrier needed to make the switch safe, and `klp_force_transition()` is the administrative escape hatch for a transition that will not complete on its own.

`klp_update_patch_state()` at `kernel/livepatch/transition.c:175` is the per-task hook that updates `task->patch_state` when the pending flag is observed. `klp_copy_process()` at `kernel/livepatch/transition.c:676` propagates patch state to a forked child, so a task created during a transition inherits the correct version. `__klp_sched_try_switch()` at `kernel/livepatch/transition.c:357` gives the scheduler a fast path for switching a task that is about to be scheduled in.

The stack check is the conservative part of the model. `klp_check_stack_func()` at `kernel/livepatch/transition.c:205` walks a saved stack looking for return addresses that fall inside an old function, and `klp_check_stack()` at `kernel/livepatch/transition.c:254` wraps that check for a whole task. `klp_try_switch_task()` only moves a task to the target state when the stack contains no old function that would be unsafe for the new code. A task that cannot be switched is retried on the next pass; `klp_send_signals()` at `kernel/livepatch/transition.c:387` escalates by signalling user space after a timeout, with `SIGNALS_TIMEOUT` set to 15 in the same file. The delayed work item `klp_transition_work` drives retries without blocking the caller of `klp_enable_patch()`.

Transition state is global and singular: `klp_transition_patch` names the one patch currently in transition, and `klp_target_state` is either `KLP_TRANSITION_PATCHED`, `KLP_TRANSITION_UNPATCHED`, or `KLP_TRANSITION_IDLE`. The `-EBUSY` check at the start of `__klp_enable_patch()` is therefore a structural constraint, not a performance optimization. `klp_reverse_transition()` at `kernel/livepatch/transition.c:627` flips the target state when a transition must be abandoned, and `klp_cancel_transition()` at `kernel/livepatch/transition.c:156` performs the full abort. `klp_synchronize_transition()` at `kernel/livepatch/transition.c:72` provides the barrier that makes the function-stack update safe for handlers already running on other CPUs. These routines are the reason a livepatch can be applied and reverted without stopping the machine.

### 30.8.5 Patch application sequence

```mermaid
sequenceDiagram
    participant U as Patch module init
    participant M as Module loader
    participant C as klp core
    participant T as transition.c
    participant P as patch.c
    participant F as ftrace
    participant K as Tasks

    U->>M: load_module() via init_module/finit_module
    M->>M: module_sig_check(), ELF validation, relocations
    M->>C: klp_module_coming() in prepare_coming_module()
    C->>C: mark mod->klp_alive, resolve target objects
    M->>U: do_init_module() runs module_init
    U->>C: klp_enable_patch(patch)
    C->>C: validate module, klp_init_patch_early()
    C->>C: klp_init_patch() resolves symbols and relocs
    C->>T: __klp_enable_patch() -> klp_init_transition()
    T->>K: initialize each task->patch_state
    C->>C: klp_pre_patch_callback() per object
    C->>P: klp_patch_object() per object
    P->>F: ftrace_location(), register_ftrace_function()
    P->>P: push klp_func onto ops->func_stack
    C->>T: klp_start_transition()
    T->>K: set TIF_PATCH_PENDING on tasks and idle threads
    C->>T: klp_try_complete_transition()
    T->>K: klp_check_stack(), switch consistent tasks
    T->>C: klp_complete_transition() clears klp_transition_patch
    C-->>U: klp_enable_patch() returns 0
```

Every edge in this diagram corresponds to a verified call or state change in the cited files: the loader calls `klp_module_coming()` from `prepare_coming_module()` at `kernel/module/main.c:3383`; `klp_enable_patch()` calls `klp_init_patch()` and `__klp_enable_patch()` at `kernel/livepatch/core.c:1172` and `:1176`; `__klp_enable_patch()` calls `klp_init_transition()`, `klp_patch_object()`, `klp_start_transition()`, and `klp_try_complete_transition()` at `kernel/livepatch/core.c:1060`, `:1082`, `:1090`, and `:1092`; `klp_patch_func()` calls `register_ftrace_function()` at `kernel/livepatch/patch.c:206`; and `klp_start_transition()` sets `TIF_PATCH_PENDING` at `kernel/livepatch/transition.c:528`.

### 30.8.6 Callbacks, sysfs, and replacement

`struct klp_callbacks` in `include/linux/livepatch_external.h:45` provides `pre_patch`, `post_patch`, `pre_unpatch`, and `post_unpatch`, with a `post_unpatch_enabled` flag. The callbacks are optional, but the pre-patch callback is the only one executed unconditionally. If it fails, no further callbacks run and the object is not patched. `klp_pre_patch_callback()`, `klp_post_patch_callback()`, `klp_pre_unpatch_callback()`, and `klp_post_unpatch_callback()` in `kernel/livepatch/core.c` invoke them. Typical uses include updating a data structure whose layout changed before the new code can see it, and restoring that structure when the patch is removed. `Documentation/livepatch/callbacks.rst` is the authoritative guide to their ordering constraints.

The sysfs interface is implemented in `kernel/livepatch/core.c` with kobject attributes. `enabled_store()` at `kernel/livepatch/core.c:361` is the write side of `/sys/kernel/livepatch/<patch>/enabled`: writing `1` enables a prepared patch and writing `0` disables it. `transition_show()`, `force_store()`, `replace_show()`, and `stack_order_show()` expose the transition state, force a transition, report the replace flag, and report the stack order. At the function level, `patched_show()` reports whether a function is patched. These files exist only when the subsystem is compiled.

`patch->replace` selects replacement semantics: when enabled, the new patch takes over from all actively used patches, and `klp_free_replaced_patches_async()` schedules cleanup of the replaced descriptors. Disabling calls `__klp_disable_patch()` at `kernel/livepatch/core.c:1015`, which reverses the transition, unpatches objects, and frees the patch asynchronously through `klp_free_patch_work_fn()`. The `finish` completion in `struct klp_patch` is what allows a caller to wait until it is safe to remove the patch module.

### 30.8.7 Shadow variables and preserved state

Changing a function is often not enough. A fix may need to attach new information to an existing object whose layout is fixed by the running kernel, or it may need to carry state across a patch and its replacement. The shadow variable API in `kernel/livepatch/shadow.c` provides that capability. A shadow variable is keyed by a pointer to the target object plus a numeric id, and is stored in a global hash table rather than in the object itself. `klp_shadow_get()` looks up the data pointer, `klp_shadow_alloc()` creates a new entry with a given size and constructor, `klp_shadow_get_or_alloc()` performs both operations atomically with respect to concurrent lookups, and `klp_shadow_free()` and `klp_shadow_free_all()` remove entries. `struct klp_shadow` in `kernel/livepatch/shadow.c` holds the hash list node, an RCU head, the object pointer, the id, and a flexible data array.

The hash table `klp_shadow_hash` is RCU-enabled and safe against concurrent `klp_shadow_free()` and `klp_shadow_get()` operations, while the `klp_shadow_lock` spinlock provides exclusive access for mutations. The concurrency notes at the top of `kernel/livepatch/shadow.c` state that the caller remains responsible for mutual exclusion on the shadow data itself and that allocation must not occur inside a spinlock. The constructor and destructor callbacks let a patch initialize and tear down complex data. `struct klp_state` in `include/linux/livepatch.h` is the patch-level counterpart: a patch declares an id and version for system-wide state that is not attached to any particular object, and the core makes it available to callbacks. Shadow variables and `struct klp_state` are part of livepatch basics because they are the mechanism that lets a behavioral fix carry the data it needs without changing the layout of kernel objects.

The `Documentation/livepatch/callbacks.rst` guide describes how pre-patch callbacks typically allocate shadow variables and how post-unpatch callbacks free them. The ordering matters: a shadow variable allocated before the new code becomes visible must remain valid until no task can still execute that code, which is why cleanup is tied to the completion of the reverse transition rather than to the unpatch call itself.

### 30.8.8 Module interaction

The livepatch core and the module loader are coupled in both directions. During a module load, `prepare_coming_module()` calls `klp_module_coming()` at `kernel/livepatch/core.c:1279`. That function checks `mod->state == MODULE_STATE_COMING`, rejects the reserved name `vmlinux`, sets `mod->klp_alive = true`, and walks every patch and object to bind object names to the newly arrived `struct module`. A patch targeting a module that was not loaded at enable time can therefore become effective when that module appears. On removal, `delete_module()` and the failure path of `do_init_module()` call `klp_module_going()` at `kernel/livepatch/core.c:1360`, which unpatches objects belonging to the departing module and clears the binding.

The other direction is `copy_module_elf()` at `kernel/module/livepatch.c`, called from `load_module()` when `is_livepatch_module()` is true. It copies the ELF header, section header table, section name string table, and symbol table index into `mod->klp_info`, adjusting the symbol table address to the core kallsyms copy because the init-memory copy will be freed. `free_module_elf()` releases that data on unload. Without this preserved ELF image, `klp_write_object_relocs()` would have no section table to walk and the patch's own references could not be relocated.

### 30.8.9 Live Update Orchestrator and Kexec Handover

**Since 7.4:** Live Update Orchestrator and Kexec Handover are new in 7.4. Livepatch and live update solve adjacent problems with opposite mechanisms. Livepatch keeps the running kernel instance and redirects selected function calls inside it; no device is reset, but the kernel version never changes. The Live Update Orchestrator (LUO) replaces the kernel with a different version through kexec while preserving selected memory and device state so that designated hardware can keep operating across the transition. The documentation at `kernel/liveupdate/luo_core.c:8-43` states the main use case — updating a kernel used as a hypervisor with minimal disruption to running virtual machines — while emphasizing that the framework itself is workload-agnostic: an in-memory cache placed in a memfd can survive the same transition. Both livepatch and LUO therefore avoid a full reboot, but livepatch is an in-place code redirection and LUO is a coordinated kernel replacement.

The memory transport underneath LUO is Kexec Handover (KHO). `CONFIG_KEXEC_HANDOVER` at `kernel/liveupdate/Kconfig:5-15` depends on `ARCH_SUPPORTS_KEXEC_HANDOVER && ARCH_SUPPORTS_KEXEC_FILE`, selects `KEXEC_FILE`, `LIBFDT`, and `CMA`, and requires both the source and target kernels to enable it. `kernel/liveupdate/kexec_handover.c:35` notes that KHO is tightly coupled with memory initialization because preserved pages must survive the new kernel's early boot before the buddy allocator touches them. Preserved pages carry a magic token `KHO_PAGE_MAGIC`, ASCII `'KHOP'`, at `kernel/liveupdate/kexec_handover.c:54`, stored together with the allocation order in `union kho_page_info` at `:60-66` inside `page->private`; `BOOTMEM_ALIGNMENT_BYTES` at `:50` keeps preserved bootmem aligned to deferred struct-page initialization. `kho_enable` at `:70` starts from `CONFIG_KEXEC_HANDOVER_ENABLE_DEFAULT` (`kernel/liveupdate/Kconfig:36-49`) and is overridden by `early_param("kho", kho_parse_enable)` at `kernel/liveupdate/kexec_handover.c:78-82`, so `kho=on` or `kho=off` controls the behavior at boot. `kernel/liveupdate/Makefile:10` compiles `kexec_handover.o` under `CONFIG_KEXEC_HANDOVER`, and the optional debugfs interface at `kernel/liveupdate/Kconfig:26-35` lets user space inspect and finalize or abort the KHO device tree.

`CONFIG_LIVEUPDATE` at `kernel/liveupdate/Kconfig:51-70` depends on `KEXEC_HANDOVER` and enables the orchestration layer, built as `luo.o` from `kho_block.o`, `luo_core.o`, `luo_file.o`, `luo_flb.o`, and `luo_session.o` (`luo-y` at `kernel/liveupdate/Makefile:3-8`, with `obj-$(CONFIG_LIVEUPDATE) += luo.o` at `:13`). It is activated by the `liveupdate=on` command-line parameter through `early_param("liveupdate", early_liveupdate_param)` at `kernel/liveupdate/luo_core.c:78-82`, and `liveupdate_enabled()` at `:244` exposes the resulting flag. On the outgoing kernel, `luo_late_startup()` at `:193` calls `luo_state_setup()` at `:154`, which allocates a preserved `struct luo_ser` through `kho_alloc_preserve()` at `:159`, writes `LUO_ABI_COMPATIBLE` (`"luo-v5"` at `include/linux/kho/abi/luo.h:68`) and an incremented `liveupdate_num`, sets up outgoing sessions and file-lifecycle-bound global data (FLBs), and publishes the root entry with `kho_add_subtree(LUO_KHO_ENTRY_NAME, luo_ser, sizeof(*luo_ser))` at `kernel/liveupdate/luo_core.c:174`. `LUO_KHO_ENTRY_NAME` is `"LUO"` at `include/linux/kho/abi/luo.h:67`, and `struct luo_ser` at `:80-85` carries the compatibility string, the update counter, and physical addresses of the session and FLB headers.

When a live update is triggered, `liveupdate_reboot()` at `kernel/liveupdate/luo_core.c:220` runs from the `reboot()` syscall path while kexec is in progress. It calls `luo_session_serialize()` at `:227` and `luo_flb_serialize()` at `:231`; the comment at `:210-218` records that any callback failure aborts KHO and undoes the `freeze()` callbacks. On the incoming kernel, `luo_early_startup()` at `:84` first requires `kho_is_enabled()`, then retrieves the `"LUO"` subtree with `kho_retrieve_subtree()` at `:99`, rejects a mismatched `LUO_ABI_COMPATIBLE` string at `:116`, restores `liveupdate_num`, calls `luo_session_setup_incoming()` at `:125` and `luo_flb_setup_incoming()` at `:129`, and releases the serialized buffer with `kho_restore_free()` at `:134`. Deserialization failure is fatal by design: `luo_restore_fail` in `kernel/liveupdate/luo_internal.h:35-42` expands to `panic()` because after a failed restore devices and memory are in an unpredictable state and continuing could leak private data.

User space orchestrates the state machine through a singleton misc device named `liveupdate`, typically `/dev/liveupdate`. `luo_dev` at `kernel/liveupdate/luo_core.c:426-433` is registered by `liveupdate_ioctl_init()` at `:435` only when live update is enabled; `luo_open()` at `:330` uses `atomic_t in_use` to permit one open process at a time so two agents cannot issue conflicting commands. `luo_ioctl()` at `:387` validates the ioctl number against `luo_ioctl_ops[]` at `:380-385` and copies the size-prefixed user structure with `copy_struct_from_user()`, the extensibility convention documented at `include/uapi/linux/liveupdate.h:16-41`. Under `LIVEUPDATE_IOCTL_TYPE` `0xBA` at `:44`, the main device supports `LIVEUPDATE_IOCTL_CREATE_SESSION` at `:84` and `LIVEUPDATE_IOCTL_RETRIEVE_SESSION` at `:119`, handled by `luo_ioctl_create_session()` at `kernel/liveupdate/luo_core.c:270` and `luo_ioctl_retrieve_session()` at `:300`, which allocate an `O_CLOEXEC` descriptor and install a session file with `fd_install()`. Session descriptors accept `LIVEUPDATE_SESSION_PRESERVE_FD` (`include/uapi/linux/liveupdate.h:154`), `LIVEUPDATE_SESSION_RETRIEVE_FD` (`:184`), `LIVEUPDATE_SESSION_FINISH` (`:216`), and `LIVEUPDATE_SESSION_GET_NAME` (`:236`). `struct liveupdate_session_preserve_fd` at `:148-152` pairs a file descriptor with an opaque `token` that the new kernel uses to restore the same resource with `struct liveupdate_session_retrieve_fd` at `:178-182`.

The kernel-side lifecycle is built from `struct luo_file_set` and `struct luo_session` at `kernel/liveupdate/luo_internal.h:52-56` and `:70-76`, with a three-tier locking hierarchy documented at `kernel/liveupdate/luo_session.c:56-80`. `luo_session_create()` at `:467` creates an empty session; `luo_session_serialize()` at `:638` writes session metadata into KHO-preserved linked blocks; `luo_session_deserialize()` at `:589` rebuilds the incoming session list; and `luo_session_retrieve()` at `:503` returns a new descriptor for a named session. Within a session, `luo_preserve_file()` at `kernel/liveupdate/luo_file.c:230` finds a compatible `struct liveupdate_file_handler` (`include/linux/liveupdate.h:101`, registered with `liveupdate_register_file_handler()` at `:236`); `luo_file_freeze()` at `kernel/liveupdate/luo_file.c:455` snapshots metadata just before kexec; `luo_retrieve_file()` at `:552` restores a file by token; and `luo_file_finish()` at `:680` releases the kernel's ownership of preserved resources. `luo_flb_serialize()` at `kernel/liveupdate/luo_flb.c:605` handles global data that is bound to a file's lifecycle rather than to a session.

`CONFIG_LIVEUPDATE_MEMFD` at `kernel/liveupdate/Kconfig:72-86` is `default LIVEUPDATE` with dependencies on `LIVEUPDATE`, `MEMFD_CREATE`, and `SHMEM`, and `mm/Makefile:104` compiles `memfd_luo.o` under it. The design note at `mm/memfd_luo.c:12` is explicit that preservation is not transparent: only selected properties survive. Contents, file size (with holes filled by allocating pages), file position, status flags, and seals known to `MEMFD_LUO_ALL_SEALS` are preserved; `MFD_HUGETLB` memfds and unknown seals are rejected with `-EOPNOTSUPP`, and `FD_CLOEXEC` is reset and must be re-applied with `fcntl()` after restore. `memfd_luo_preserve_folios()` at `:87` moves the folios into KHO-preserved memory, `memfd_luo_preserve()` at `:257` and `memfd_luo_freeze()` at `:323` implement the handler callbacks, and `memfd_luo_handler` at `:603` registers `memfd_luo_file_ops` at `:592-601` through `liveupdate_register_file_handler()` at `:610`.

In the reference build `CONFIG_KEXEC_HANDOVER`, `CONFIG_LIVEUPDATE`, and `CONFIG_LIVEUPDATE_MEMFD` are all NOT SET, so live update is source-tree capability rather than active behavior here. The contrast with [Chapter 28, Tracing and observability](28-tracing-and-observability.md) §28.11.2 is deliberate: kdump uses a planned or crash-triggered kexec to capture a `vmcore` for post-failure analysis, whereas LUO uses kexec and KHO to keep selected user and device state alive across a planned kernel replacement. Neither is a substitute for the other, and neither is the same as livepatch's in-place function redirection described in sections 30.8.1 through 30.8.8.

## 30.9 Interactions with other subsystems

### 30.9.1 Boot and initialization

[Chapter 3, Boot and initialization](03-boot-and-initialization.md) owns the initcall mechanism. `do_init_module()` calls `do_one_initcall(mod->init)` and relies on its return convention, but the levels and ordering of initcalls are not re-derived here. Built-in modules use the `module_init()` form at `include/linux/module.h:89` that expands to `__initcall(x)`, while loadable modules use the form at `include/linux/module.h:131` that defines `init_module()` as an alias of the supplied initializer, which the loader invokes through `mod->init`. The corresponding `module_exit()` forms are at `include/linux/module.h:101` and `:139`; the loadable form stores the exit function in `struct module` for `delete_module()` to call.

### 30.9.2 System calls and entry

[Chapter 6, System calls and entry](06-system-calls-and-entry.md) owns the syscall ABI. This chapter names the three module-related system calls and their flags, but not the entry stub, the register conventions, or the seccomp filtering that may block them. Audit logging of module loads through `audit_log_kern_module()` is a policy feature whose full treatment belongs elsewhere.

### 30.9.3 Device model and drivers

[Chapter 23, Device model and drivers](23-device-model-and-drivers.md) owns modalias generation and driver binding. A bus uevent carrying `MODALIAS` causes user space to load the matching module by alias, and the module's driver registration then drives the device-driven attach path. `struct device_driver` embeds a pointer to `struct module`, which is how a bound driver keeps its module alive; that reference is one of the users counted by `module_refcount()` and checked by `try_stop_module()`.

### 30.9.4 Security and hardening

[Chapter 27, Security and hardening](27-security-and-hardening.md) owns the policy that can reject a load. `module_sig_check()` calls `security_locked_down(LOCKDOWN_MODULE_SIGNATURE)` when verification fails without enforcement, and `may_init_module()` enforces `modules_disabled`. GPL-only symbol checks and taints are module-loader mechanics, but the decision to treat a taint as a policy violation is a security concern.

### 30.9.5 Tracing and observability

[Chapter 28, Tracing and observability](28-tracing-and-observability.md) owns ftrace and the trace events. This chapter uses `ftrace_location()`, `ftrace_set_filter_ip()`, and `register_ftrace_function()` as services, and names `trace_module_load()` as the load event. The ftrace handler that livepatch installs is described here only as far as its function-selection logic; how ftrace reaches that handler is chapter 28's subject.

### 30.9.6 Virtualization

[Chapter 29, Virtualization](29-virtualization.md) fixes the canonical names listed in section 30.1.2. Those names are the concrete examples for namespaced exports and for livepatch targets: a patch could target `vcpu_run()` in the kernel image, or a named built-in function such as `kvm_vcpu_ioctl()`. The point of fixing the spellings in one place is that module namespace imports and patch descriptors must match the source exactly.

## 30.10 Configuration labels and reference states

The table records the exact symbols and states used in this chapter. States distinguish a literal defconfig line, a Kconfig default with satisfied dependencies, and a defaultless bool that is absent from the defconfig and has no satisfied enable chain. Three categories must not be mixed: source-tree capability, build-time state, and runtime behavior.

| Symbol | State in reference x86_64 build | Evidence and consequence |
| --- | --- | --- |
| `CONFIG_MODULES` | `=y` | `arch/x86/configs/x86_64_defconfig:55`; loadable modules are compiled and usable |
| `CONFIG_MODULE_UNLOAD` | `=y` | `arch/x86/configs/x86_64_defconfig:56`; the unload path is active |
| `CONFIG_KALLSYMS` | enabled by `default y` | `init/Kconfig:1904-1911`; no literal defconfig line; symbol table available to the loader and debuggers |
| `CONFIG_KALLSYMS_ALL` | `=y` | `arch/x86/configs/x86_64_defconfig:28`; full symbol table, a livepatch dependency |
| `CONFIG_SYSFS` | enabled | required by `CONFIG_LIVEPATCH` and by module parameter attributes; present in the reference configuration |
| `CONFIG_MODULE_SIG` | not set | defaultless bool at `kernel/module/Kconfig:252-273`; absent from defconfig; signature verification not compiled in |
| `CONFIG_MODULE_SIG_FORCE` | not set | depends on `MODULE_SIG` at `kernel/module/Kconfig:274-279`; follows its parent |
| `CONFIG_MODULE_SIG_ALL` | not set | `default y` at `kernel/module/Kconfig:283-288` inside `if MODULE_SIG || IMA_APPRAISE_MODSIG` (line 281); neither branch is set, so automatic signing is not effective |
| `CONFIG_LIVEPATCH` | not set | defaultless bool at `kernel/livepatch/Kconfig:7-21`; ftrace prerequisites absent; patch subsystem not compiled |
| `CONFIG_HAVE_LIVEPATCH` | enabled by select | selected for x86_64 at `arch/x86/Kconfig:268`; architecture support exists but does not satisfy the ftrace dependencies |
| `CONFIG_FUNCTION_TRACER` | not set | defaultless at `kernel/trace/Kconfig:243-261`; absent from defconfig |
| `CONFIG_DYNAMIC_FTRACE` | not set | `default y` at `kernel/trace/Kconfig:309-331` but depends on `FUNCTION_TRACER`; follows its parent |
| `CONFIG_DYNAMIC_FTRACE_WITH_REGS` | not set | `def_bool y` at `kernel/trace/Kconfig:332-336` but depends on `DYNAMIC_FTRACE` |
| `CONFIG_DYNAMIC_FTRACE_WITH_ARGS` | not set | `def_bool y` at `kernel/trace/Kconfig:346-350` but depends on `DYNAMIC_FTRACE` |
| `CONFIG_KEXEC_HANDOVER` | not set | defaultless bool at `kernel/liveupdate/Kconfig:5-15`; absent from defconfig; no select chain; KHO memory handover not compiled |
| `CONFIG_KEXEC_HANDOVER_ENABLE_DEFAULT` | not applicable here | `kernel/liveupdate/Kconfig:36-49`; only meaningful when `KEXEC_HANDOVER` is enabled; otherwise `kho=on` at boot has no effect |
| `CONFIG_KEXEC_HANDOVER_DEBUGFS` | not set | `default KEXEC_HANDOVER` at `kernel/liveupdate/Kconfig:26-35`; depends on `KEXEC_HANDOVER` |
| `CONFIG_LIVEUPDATE` | not set | defaultless bool with `depends on KEXEC_HANDOVER` at `kernel/liveupdate/Kconfig:51-70`; `/dev/liveupdate` not registered |
| `CONFIG_LIVEUPDATE_MEMFD` | not set despite `default LIVEUPDATE` | `kernel/liveupdate/Kconfig:72-86`; depends on `LIVEUPDATE`, `MEMFD_CREATE`, and `SHMEM`; `mm/Makefile:104` does not build `memfd_luo.o` |

The active set is therefore unambiguous. Module loading, unloading, kallsyms, and sysfs parameter access are active behavior in the reference build. Signature verification, livepatch, and live-update state handover are source-supported but gated off: no signature is checked, no patch can be enabled, no KHO-preserved memory is created, and the corresponding `struct module` fields and sysfs directories do not exist. Two traps deserve emphasis. First, the presence of `kernel/livepatch/core.c` and `kernel/liveupdate/luo_core.c` in the tree proves that Linux 7.4 implements livepatching and live updates, not that this configuration built them. Second, `CONFIG_MODULE_SIG_ALL` and `CONFIG_LIVEUPDATE_MEMFD` both have default lines that are easy to misread; their dependencies are not satisfied here, so neither default takes effect.

## 30.11 Further reading and canonical names

The following official documentation paths are verified in the 7.4 tree:

- `Documentation/admin-guide/module-signing.rst` — the build and key-management side of module signatures.
- `Documentation/livepatch/index.rst` — the entry point for livepatch documentation.
- `Documentation/livepatch/livepatch.rst` — the consistency model, transitions, and patch lifecycle.
- `Documentation/livepatch/api.rst` — the patch module API, including `klp_enable_patch()` and the descriptor structures.
- `Documentation/livepatch/callbacks.rst` — pre and post callback ordering and constraints.
- `Documentation/core-api/liveupdate.rst` — the Live Update Orchestrator overview, sessions, file handlers, and FLBs.
- `Documentation/core-api/kho/index.rst` and `Documentation/core-api/kho/abi.rst` — Kexec Handover design and preserved-memory ABI.
- `Documentation/mm/memfd_preservation.rst` — which memfd properties survive a live update and which are reset.

The source anchors used throughout this chapter are `kernel/module/main.c`, `kernel/module/internal.h`, `kernel/module/signing.c`, `kernel/module/sysfs.c`, `kernel/module/livepatch.c`, `kernel/params.c`, `include/linux/module.h`, `include/linux/moduleparam.h`, `include/linux/export.h`, `include/linux/vermagic.h`, `include/linux/livepatch.h`, `kernel/livepatch/core.c`, `kernel/livepatch/patch.c`, `kernel/livepatch/patch.h`, `kernel/livepatch/transition.c`, `kernel/liveupdate/Kconfig`, `kernel/liveupdate/Makefile`, `kernel/liveupdate/luo_core.c`, `kernel/liveupdate/luo_internal.h`, `kernel/liveupdate/luo_session.c`, `kernel/liveupdate/luo_file.c`, `kernel/liveupdate/luo_flb.c`, `kernel/liveupdate/kexec_handover.c`, `include/linux/liveupdate.h`, `include/linux/kho/abi/luo.h`, `include/uapi/linux/liveupdate.h`, `mm/memfd_luo.c`, `mm/Makefile`, `kernel/livepatch/Kconfig`, `kernel/module/Kconfig`, `init/Kconfig`, `kernel/trace/Kconfig`, `arch/x86/Kconfig`, `arch/x86/kernel/module.c`, and `arch/x86/configs/x86_64_defconfig`.

The canonical module names fixed by this chapter for use by chapter 31 are `struct module`, `struct load_info`, `struct module_use`, `struct kernel_param`, `struct kernel_param_ops`, `struct klp_func`, `struct klp_object`, `struct klp_patch`, `struct klp_callbacks`, `struct klp_ops`, `load_module()`, `do_init_module()`, `delete_module()`, `module_sig_check()`, `parse_args()`, `klp_enable_patch()`, `__klp_enable_patch()`, `klp_init_patch()`, `klp_patch_object()`, `klp_ftrace_handler()`, `klp_start_transition()`, `klp_try_complete_transition()`, and `klp_complete_transition()`. Each is spelled exactly as it appears in the cited 7.4 source paths, so later build and tooling discussions can refer to them without inventing aliases.
