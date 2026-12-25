# Chapter 28: Tracing and observability

This chapter describes how Linux 7.4 on x86_64 turns kernel activity into observable records — through ftrace, static tracepoints and trace events, the per-CPU ring buffer, perf events, kprobes and uprobes, eBPF and its verifier, the tracefs control surface and trace-cmd tooling, and crash and panic diagnostics — and labels every mechanism against the reference `x86_64_defconfig` build. This chapter implements its own material and consumes C5 via [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md) and C6 via [Chapter 12, Synchronization](12-synchronization.md).

Validated against: Linux 7.4 (x86_64)

## 28.1 Three questions about a running kernel

An operator watching a live Linux system asks three questions that are easy to state and surprisingly hard to answer from inside the kernel. *What happened?* asks for a faithful record of discrete events: a scheduler context switch, a block request issued, a file opened, a packet dropped. *How often and how long?* asks for counts and latencies, often sampled from hardware counters or gathered by instrumenting hot paths. *Why did it go wrong?* asks for the state of the machine at the moment of failure, including firmware and bootloader state that no running kernel can still hold.

Linux answers these with a set of subsystems that share machinery but are not a single monolith. Static tracepoints are compiled into specific sites and are almost free when disabled. Trace events wrap those tracepoints (or dynamic probe sites) in a uniform record format and write them into per-CPU ring buffers. ftrace provides the control plumbing and, when function tracing is compiled in, a way to instrument every function. Perf events sit on top of both software events and hardware performance counters and expose them through one system call. Kprobes and uprobes let an administrator place a breakpoint at nearly any kernel or user address and turn it into a trace event. eBPF lets a verified program run in kernel context and consume those same events. tracefs exposes the whole configuration namespace as files, and trace-cmd gives user space a compact way to record and report. Finally, when the kernel cannot continue at all, panic, kmsg_dump, and kexec-based kdump preserve the last evidence.

Keeping these in one chapter is useful because they intersect at concrete points that are otherwise easy to describe incorrectly. A trace event is registered through `struct trace_event_call`, and that same object carries perf-side fields under `CONFIG_PERF_EVENTS`. A kprobe can either call a handler directly or be converted into a trace event through kprobe events. A perf event can be opened on a tracepoint. An eBPF program can attach to a tracepoint, a kprobe, or a perf event, but only when `CONFIG_BPF_SYSCALL` and `CONFIG_BPF_EVENTS` are enabled — and in the reference build they are not. Understanding where the joints are is the same as understanding which features are actually present.

The most important discipline in this chapter is separating *compiled in*, *enabled in the reference build*, and *active at runtime*. The reference configuration is upstream `arch/x86/configs/x86_64_defconfig`. Many tracing symbols have no literal line in that file and are enabled by Kconfig defaults or by a `select` from another option; others have a default that is defeated by a missing dependency. A reader who equates "no defconfig line" with "not compiled" will conclude, wrongly, that tracepoints and perf events are absent. A reader who equates "source file exists in the tree" with "usable in this build" will conclude, wrongly, that the BPF verifier runs here. Section 28.15 records every state with evidence.

> **Then and now:** In 2.6-era kernels, high-volume event capture was assembled from relay channels and per-tracer control files under debugfs, and each tracer exposed its own ad-hoc format. Linux 7.4 replaced that picture with a single trace-event layer, one shared per-CPU ring buffer, and a dedicated tracefs mounted at `/sys/kernel/tracing`; the compatibility automount under debugfs is now marked deprecated in `kernel/trace/Kconfig:221-232`. Relay survives only in narrow paths such as `CONFIG_BLK_DEV_IO_TRACE`, not as the general event transport.

### 28.1.1 Ownership boundary

This chapter is the single owning definition for the tracing and observability mechanisms used elsewhere in the book. It owns the overview of the tracing subsystem, ftrace integration, tracepoints and trace events, the ring buffer, perf events, kprobes and uprobes, eBPF and its verifier, the tracefs and trace-cmd framing, and crash and panic diagnostics. Sibling chapters consume these definitions and must not re-derive them.

[Chapter 12, Synchronization](12-synchronization.md) owns the spinlocks, mutexes, RCU usage, and wait queues that the tracing core relies on; this chapter names the locking at the point where a buffer or registration path takes it but does not explain the primitives. [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md) owns interrupt delivery and the `int3` exception used by kprobes; this chapter explains how a probe handler is reached from that exception, not how the exception itself is dispatched. [Chapter 22, File I/O and io_uring](22-file-io-and-io-uring.md) owns the I/O models; this chapter links to it when discussing io_uring observability and does not repeat the ring or submission mechanics.

> **Concept anchor (C6):** At the operating-system level, concurrent contexts need ordering rules: locks, atomics, and memory barriers make shared state predictable, and read-mostly structures need a way to let readers proceed while writers publish changes. The kernel must implement those primitives and the disciplines for using them so a tracer can register and unregister probes safely while other CPUs are recording events. Chapter 12 owns spinlocks, mutexes, RCU, and wait queues; see [Chapter 12, Synchronization](12-synchronization.md). This chapter consumes them at the points where tracing touches shared state: the per-CPU ring buffer takes a lock with interrupts disabled, and tracepoint probe arrays are published with RCU so hot-path readers keep using an old array until their grace period ends. Naming those dependencies is enough here; the implementation of the lock, the grace-period mechanics, and the wait-queue wakeups belong entirely to chapter 12 and are not re-derived.

[Chapter 27, Security and hardening](27-security-and-hardening.md) owns the LSM hooks and audit records that some security events emit; this chapter treats those as event sources and does not re-derive the hook dispatch. [Chapter 6, System calls and entry](06-system-calls-and-entry.md) owns the system-call boundary that `perf_event_open()` and the `bpf()` syscall cross; this chapter starts at the syscall entry already defined there. [Chapter 29, Virtualization](29-virtualization.md) and [Chapter 30, Modules and livepatch](30-modules-and-livepatch.md) are consumers of the probe and verifier concepts defined here; they link back rather than restate them.

The negative boundary matters just as much. This chapter does not describe how a spinlock is implemented, how an interrupt descriptor is installed, how a folio is read, or how a denial is authorized. It does not describe how an io_uring request is submitted and completed — that is chapter 22. What it supplies is the authoritative description of how a kernel event becomes a record, which object holds the record, and which configuration symbol decides whether the path exists in the reference build.

### 28.1.2 Reference configuration in one paragraph

The source of truth is the Linux 7.4 source tree; the reference configuration is `arch/x86/configs/x86_64_defconfig`. `CONFIG_DEBUG_KERNEL=y` appears at line 264, and `CONFIG_FTRACE` is enabled by `default y if DEBUG_KERNEL` at `kernel/trace/Kconfig:212-215` with no literal defconfig line. `CONFIG_FUNCTION_TRACER` is a defaultless bool at `kernel/trace/Kconfig:243-261`, absent from the defconfig, so function-graph tracing, dynamic ftrace patching, and `CONFIG_FPROBE` are all NOT SET in this build. `CONFIG_TRACEPOINTS` and `CONFIG_RING_BUFFER` are enabled through the `TRACING` selects at `kernel/trace/Kconfig:187-197`, and `CONFIG_BLK_DEV_IO_TRACE=y` at defconfig line 269 also selects `TRACEPOINTS` and `GENERIC_TRACER` at `kernel/trace/Kconfig:739-746`. `CONFIG_KPROBES=y` is literal at defconfig line 53 and `CONFIG_KPROBE_EVENTS` is enabled by `default y` at `kernel/trace/Kconfig:802-820`; uprobes, uprobe events, and perf events are enabled by defaults and architecture selects described in section 28.15. On the other side, `CONFIG_BPF` is enabled because `CONFIG_NET=y` at defconfig line 63 selects it at `net/Kconfig:6-10`, but `CONFIG_BPF_SYSCALL` is NOT SET (`default n` at `kernel/bpf/Kconfig:31-41`, absent from defconfig, no satisfied select), so the verifier object at `kernel/bpf/Makefile:9` is not compiled. `CONFIG_BPF_JIT` (`kernel/bpf/Kconfig:46-61`), `CONFIG_BPF_EVENTS`, and `CONFIG_BPF_KPROBE_OVERRIDE` are also NOT SET. Section 28.15 is the complete table.

## 28.2 The tracing subsystem overview

### 28.2.1 Sources, collectors, buffers, and consumers

It helps to model tracing as four layers even though the code does not declare them as such. *Sources* are the places that generate events: a static tracepoint compiled into a function, a kprobe or uprobe placed at an address, a perf hardware counter overflow, a function entry instrumented by ftrace, or a panic path writing a crash record. *Collectors* turn a source into a uniform event: the trace-event layer formats a `struct trace_event_call` and writes a binary record; the perf core wraps a counter or software event in `struct perf_event`; an eBPF program can be a collector when it is attached to a source. *Buffers* hold the records until user space drains them: the ftrace per-CPU ring buffer, the perf ring buffer, or, for crashes, the kmsg buffer and pstore. *Consumers* are user-space tools: `trace-cmd`, `perf`, `bpftrace`, or a custom reader that mmaps a ring.

The layers are connected by registration interfaces rather than by direct calls between tools. A tracepoint is connected to a trace event by `tracepoint_probe_register()` in `kernel/tracepoint.c:564`. A trace event is registered with the ftrace event core by `register_trace_event()` in `kernel/trace/trace_output.c:882` (called from `kernel/trace/trace_events.c:658`). A perf event is opened on a PMU or on a tracepoint-derived PMU through `perf_event_open()`. An eBPF program is attached only through the `bpf()` syscall path in `kernel/bpf/syscall.c:6602`, which in this build is gated off. The practical consequence is that a reader can follow one interface at a time: enabling a tracepoint, formatting its record, and reading its buffer are three separable steps.

### 28.2.2 Tracing subsystem overview diagram

```mermaid
flowchart TB
    subgraph SRC["Event sources"]
        TP["static tracepoint<br/>struct tracepoint"]
        KP["kprobe / uprobe<br/>struct kprobe"]
        PF["perf PMU counter<br/>struct perf_event"]
        FT["ftrace site<br/>struct ftrace_ops"]
        PN["panic / kmsg_dump"]
    end
    subgraph COLL["Collectors and formatters"]
        TE["trace-event layer<br/>struct trace_event_call<br/>struct trace_event_class"]
        PC["perf core<br/>struct perf_event<br/>struct pmu"]
        BP["eBPF program<br/>struct bpf_prog — gated off here"]
        VH["verifier<br/>bpf_check — gated off here"]
    end
    subgraph BUF["Buffers"]
        RB["per-CPU ring buffer<br/>struct trace_buffer"]
        PR["perf mmap ring"]
        KB["printk / kmsg / pstore"]
    end
    subgraph CON["Consumers"]
        TC["trace-cmd"]
        PFU["perf tool"]
        BP2["bpftrace / libbpf"]
    end
    TP -->|"tracepoint_probe_register"| TE
    KP -->|"kprobe events"| TE
    TP -->|"perf tracepoint PMU"| PC
    PF --> PC
    FT -->|"ftrace_ops callback"| RB
    TE -->|"trace_event_buffer_reserve"| RB
    PC --> PR
    PN --> KB
    VH -.->|"verifies before load"| BP
    BP -.->|"attach to tracepoint / kprobe / perf"| TE
    RB --> TC
    PR --> PFU
    BP2 -.->|"loads via bpf()"| VH
    classDef off stroke-dasharray: 5 5;
    class BP,VH,BP2 off;
```

Dashed nodes in the diagram are the eBPF path: the code exists in the tree and this chapter owns its definition, but `CONFIG_BPF_SYSCALL` is NOT SET in the reference build, so the load-and-verify route is not compiled. Everything on the solid path — tracepoints, trace events, the ring buffer, kprobes and uprobe events, perf events, and the panic/kmsg path — is reachable in the reference configuration.

### 28.2.3 The role of tracefs

The control surface for almost all of this is tracefs, a dedicated filesystem normally mounted at `/sys/kernel/tracing`. Files such as `available_events`, `set_event`, `kprobe_events`, and `trace` are not ordinary data files; reading or writing them calls into the tracing core and registers or unregisters events. `tracefs_create_file()` at `fs/tracefs/inode.c:612` and `tracefs_create_dir()` at `fs/tracefs/inode.c:699` are the constructors used by the event and ftrace code to build the hierarchy. The `TRACEFS_AUTOMOUNT_DEPRECATED` option at `kernel/trace/Kconfig:221-224` reflects the historical debugfs mount; the dedicated tracefs mount is the supported interface.

A few control files are worth naming because they are the interface every later section assumes. `available_events` lists the static events the kernel compiled, `available_filter_functions` lists the functions a function tracer could filter, `set_event` is written to enable or disable events, `kprobe_events` and `uprobe_events` accept dynamic-event specifications, `trace` renders buffered records through each event's `print_fmt`, and `trace_pipe` streams them to a blocking reader. Each of these files is generated by the tracing core rather than stored on disk, so a tool can discover the available interface by listing the directory. `CONFIG_BOOTTIME_TRACING` at `kernel/trace/Kconfig:234-242` adds a boot-config mechanism for setting up ftrace before driver initialization, with `select BOOT_CONFIG`, which is the route for tracing problems that occur before user space can mount tracefs at all.

This matters for configuration reasoning. A subsystem can be compiled and its events registered, but with tracefs unmounted an administrator has no control files to write. Conversely, the presence of a file such as `kprobe_events` in a tracefs listing says that `CONFIG_KPROBE_EVENTS` was enabled at build time, not that a probe is currently armed. Runtime state lives in the file contents and in kernel memory; build state lives in the Kconfig table. The same distinction applies to the tracing clock and to the per-CPU buffer size: both are settings visible through tracefs, and changing them affects only future records, never the build state recorded in section 28.15.

## 28.3 ftrace integration

### 28.3.1 The ftrace core and ftrace_ops

ftrace is both a tracing framework and the registry that the trace-event layer uses for its control files. Its central registration object is `struct ftrace_ops` at `include/linux/ftrace.h:450`. A caller fills `func` with the callback to invoke, may set `private` for caller-owned data, and uses `flags` to describe the filter semantics. When `CONFIG_DYNAMIC_FTRACE` is enabled, additional fields such as `local_hash`, `func_hash`, `trampoline`, and `ops_func` support per-function filtering and direct calls; those fields are compiled out in the reference build because the prerequisite is absent.

The global list `ftrace_ops_list` at `include/linux/ftrace.h:472` holds the registered operations, terminated by `ftrace_list_end`. The macro `do_for_each_ftrace_op` at `include/linux/ftrace.h:484` walks that list with raw RCU dereferences; the comment at lines 476-483 explains that removed entries are leaked rather than reclaimed, so no grace-period wait is required during traversal. This is a deliberate simplification in a path that can be called from many contexts.

### 28.3.2 Registering and unregistering a callback

`register_ftrace_function()` at `kernel/trace/ftrace.c:9291` is the public entry point. It takes `ftrace_lock` indirectly through `lock_direct_mutex()`, calls `prepare_direct_functions_for_ipmodify()` to handle trampolines that would be affected by instruction patching, and then calls `register_ftrace_function_nolock()` to insert the ops. The comment at `kernel/trace/ftrace.c:9280-9290` warns that the callback and everything it calls must be marked `notrace`, or the tracer will recurse into itself. `unregister_ftrace_function()` at `kernel/trace/ftrace.c:9314` takes `ftrace_lock`, calls `ftrace_shutdown()` with no flags, releases the lock, and then runs `cleanup_direct_functions_after_ipmodify()`. Both are exported with `EXPORT_SYMBOL_GPL`, which is why in-tree modules and the trace-event layer are the realistic callers.

The `flags` word on `struct ftrace_ops` controls what the callback receives and how it may behave. `FTRACE_OPS_FL_SAVE_REGS` at `include/linux/ftrace.h:347` asks the call site to pass saved registers, and `FTRACE_OPS_FL_SAVE_REGS_IF_SUPPORTED` at line 348 downgrades that request on sites that cannot provide them; the reconciliation is done in `kernel/trace/ftrace.c:347-359`. `FTRACE_OPS_FL_IPMODIFY` at `include/linux/ftrace.h:357` declares that the callback may alter the instruction pointer, which is the mechanism behind function override and livepatch-like consumers; it is why `register_ftrace_function()` bothers with the `prepare_direct_functions_for_ipmodify()` step. `FTRACE_OPS_FL_PERMANENT` at `include/linux/ftrace.h:361` keeps an ops active even when global `ftrace_enabled` is false, checked at `kernel/trace/ftrace.c:360`. `FTRACE_OPS_FL_SAVE_ARGS` at `include/linux/ftrace.h:368` is an alias for saving registers, which is how an argument-capturing consumer such as kprobe events requests the register state it needs to read parameters.

`register_ftrace_function_nolock()` performs the insert under the caller's lock, and `ftrace_shutdown()` at `kernel/trace/ftrace.c:3184` is the shared teardown used by `unregister_ftrace_function()`; the `FTRACE_OPS_FL_IPMODIFY` check at `kernel/trace/ftrace.c:1548` illustrates how an ops that changes the instruction pointer is constrained while it is enabled. The registration list is ordered, and the `saved_func` field on each ops lets a later registrant chain to the previous callback, so multiple consumers can coexist on the same site. These details explain why the API is more than a simple list append: it must preserve register state, respect patching constraints, and keep recursion under control.

These two functions are compiled regardless of `CONFIG_FUNCTION_TRACER`; they are part of the ftrace control infrastructure that is enabled by `CONFIG_FTRACE`. The distinction is important. In the reference build, a subsystem can register an ftrace callback through this API, but the compiler-generated function-entry hooks that make "trace every function" possible are not present. The registration API and the function-tracing consumer are separate features.

### 28.3.3 Function tracing, dynamic ftrace, and the graph tracer are gated off

`CONFIG_FUNCTION_TRACER` is declared at `kernel/trace/Kconfig:243-261` as a defaultless bool depending on `HAVE_FUNCTION_TRACER`. It is absent from `arch/x86/configs/x86_64_defconfig`, so it is NOT SET. Its help text describes the mechanism that a reader may know from other kernels: a compiler-inserted five-byte no-op at each function entry that is patched into a tracer call when tracing is enabled. Because the symbol is off, this chapter does not claim that patching, function-graph tracing, or `CONFIG_FPROBE` are active here. `CONFIG_DYNAMIC_FTRACE` and `CONFIG_FUNCTION_GRAPH_TRACER` are downstream options whose prerequisites are absent; `CONFIG_FPROBE` is likewise NOT SET. Their design is part of the kernel's tracing story but not part of this reference build's runtime behavior.

What remains enabled is the tracing infrastructure itself: `CONFIG_FTRACE` selects the framework, `CONFIG_TRACING` supplies `CONFIG_RING_BUFFER` and `CONFIG_TRACEPOINTS`, and the `CONFIG_NOP_TRACER` default at `kernel/trace/Kconfig:10-12` provides the always-present no-op tracer. The `available_tracers` file in tracefs reflects that set. A reader who expects to see `function` and `function_graph` in that list on this build will not find them, and that is a consequence of the configuration, not a missing file.

## 28.4 Tracepoints

### 28.4.1 Static tracepoints and struct tracepoint

A static tracepoint is a call site compiled into the kernel: when disabled it is a single static-key branch that is almost free, and when enabled it calls each registered probe. The descriptor is `struct tracepoint` at `include/linux/tracepoint-defs.h:39`. Its fields are the tracepoint `name`, a `struct static_key_false key` that gates the fast path, a `static_call_key` and `static_call_tramp` pair for patched direct calls on architectures that support static calls, an `iterator` and `probestub` used by tooling and by BPF, and an RCU-protected `funcs` pointer to the array of active probes.

The `CONFIG_TRACEPOINTS` symbol is enabled in the reference build. It is selected by `CONFIG_TRACING` at `kernel/trace/Kconfig:191`, and `CONFIG_TRACING` is itself pulled in by `CONFIG_GENERIC_TRACER`, which is selected by `CONFIG_BLK_DEV_IO_TRACE=y` at `kernel/trace/Kconfig:739-746` and by the kprobe and uprobe event options described later. There is no literal `CONFIG_TRACEPOINTS` line in the defconfig, so a grep of that file alone would give the wrong answer. Static tracepoints are therefore available as event sources in this build.

### 28.4.2 Registration and the probe array

`tracepoint_probe_register()` at `kernel/tracepoint.c:564` is the common registration entry; it delegates to `tracepoint_probe_register_prio()` and `tracepoint_probe_register_prio_may_exist()` at lines 454 and 425, which in turn call `tracepoint_add_func()` at line 277. The add path allocates a new `struct tracepoint_func` array, inserts the new probe at the priority-ordered position, publishes it with `rcu_assign_pointer()`, and enables the static key when the first probe appears. Removal takes the mirror path and disables the key when the last probe is gone. The RCU publication is what lets readers on hot CPUs continue using the old array until their grace period ends.

`struct tracepoint_func` at `include/linux/tracepoint-defs.h:26` is the per-probe record: a `func` pointer, the `data` passed to it, and an integer `prio`. Priority is assigned by the caller at registration; `tracepoint_probe_register()` uses the default probe priority, while `tracepoint_probe_register_prio()` lets a caller specify a value. The add path sorts by `prio` ascending, so a probe with a lower numeric priority runs earlier. The `struct tracepoint_ext` at line 32 carries per-tracepoint `regfunc` and `unregfunc` callbacks invoked when the first probe is added or the last is removed, plus a `faultable` flag that records whether the site may be used from a faultable context. These hooks are how a subsystem can do one-time setup keyed on a tracepoint becoming active rather than on each probe registration.

Registration order matters because the array is priority-ordered: a higher-priority probe runs first. This is the mechanism by which the trace-event layer and a BPF program can both sit on the same tracepoint without one overwriting the other. The static key on `struct tracepoint` hides the entire array when it is empty, so a compiled-in but unused tracepoint costs one predictable branch; the static call pair removes the indirect function pointer on the hot path for architectures that define it. In the reference build only the trace-event and perf consumers are compiled; the BPF consumer is gated off with the rest of the syscall path.

### 28.4.3 Trace events and struct trace_event_call

A trace event is the uniform record-producing wrapper around a source. Its descriptor is `struct trace_event_call` at `include/linux/trace_events.h:376`. The `list` links it into the event registry, `class` points at a `struct trace_event_class`, and the union of `name` and `tp` lets the same object stand for a dynamic event or a static tracepoint — the `TRACE_EVENT_FL_TRACEPOINT` flag selects the interpretation. The `event` member carries the `struct trace_event` callbacks used to format the record, `print_fmt` holds the format string, and the `module` or `refcnt` union implements lifetime rules for static versus dynamic events.

The `class` field points to `struct trace_event_class` at `include/linux/trace_events.h:289`, which supplies the system name, the probe function, the registration callback `reg`, the `fields_array` describing the record layout, and `raw_init`. Under `CONFIG_PERF_EVENTS`, the class also carries `perf_probe`, and the call itself gains `perf_refcount`, a per-CPU `perf_events` list, a `prog_array`, and a `perf_perm` callback at `include/linux/trace_events.h:399-406`. That block is the concrete joint between trace events and perf: a tracepoint-derived perf event is created through these fields, and the same `struct trace_event_call` is the object both subsystems refer to. Because `CONFIG_PERF_EVENTS` is enabled here, those fields are present in this build.

### 28.4.4 The event format and user-visible fields

Events are declared in source with the `TRACE_EVENT` family of macros, which generate the descriptor, the probe function, and the format callbacks from a single definition. `trace_event_raw_init()` at `kernel/trace/trace_events.c` performs the late initialization of the raw fields, and `register_trace_event()` in `kernel/trace/trace_output.c:882` (called from `kernel/trace/trace_events.c:658`) inserts the call into the registry. The generated `fields_array` is what the `format` file in tracefs exposes: a list of field names, types, offsets, and sizes that lets `trace-cmd` decode a binary record without kernel headers.

This format contract is the reason trace events scale as an observability interface. A tool does not need to know the C layout of each event; it reads the format file once and interprets the ring-buffer records accordingly. The same contract is used by the perf tool when it opens a tracepoint PMU, which is why a single event definition can be consumed through both trace-cmd and perf without duplication in the kernel.

## 28.5 The ring buffer and trace event flow

### 28.5.1 struct trace_buffer and per-CPU buffers

Event records are stored in `struct trace_buffer`, defined at `kernel/trace/ring_buffer.c:581`. The `flags` field records options such as overriding the clock; `cpus` is the number of per-CPU buffers; `record_disabled` and `resizing` are atomic gates used during hotplug and resize; `buffers` is an array of `struct ring_buffer_per_cpu` pointers; `clock` is the timestamp function; and `irq_work` supports deferred wakeups of readers. Storing one buffer per CPU is what makes the common write path lockless on the producer side: a CPU reserves space in its own buffer and does not contend with other CPUs.

Each per-CPU buffer is a linked list of pages with a commit counter. `struct ring_buffer_per_cpu` at `kernel/trace/ring_buffer.c:522` holds the page list, the head and reader pages, the commit index, and the per-CPU lock; the earlier portion of that structure at lines 546-579 includes the `new_pages` list, an `update_pages_work` work item, and a completion used when pages are added lazily. A writer calls `ring_buffer_lock_reserve()` at `kernel/trace/ring_buffer.c:5093` to obtain a `struct ring_buffer_event` and a write lock, fills the payload, and then calls `ring_buffer_unlock_commit()` at `kernel/trace/ring_buffer.c:4623` to publish it. Internal helpers `rb_start_commit()` at `kernel/trace/ring_buffer.c:4294` and `rb_commit()` at `kernel/trace/ring_buffer.c:4405` bracket the write, while `rb_end_commit()` at `kernel/trace/ring_buffer.c:4360` closes the reader side. The lock is per-CPU and is taken with interrupts disabled, so an event can be recorded from interrupt context — which is essential because tracepoints in the interrupt and scheduler paths are common consumers. The trace-event layer wraps this in `trace_event_buffer_reserve()` at `kernel/trace/trace_events.c`, using `struct trace_event_buffer` at `include/linux/trace_events.h:315` to carry the buffer, event, trace file, entry pointer, context word, and optional `struct pt_regs` through the reserve-and-commit sequence.

> **Concept anchor (C5):** At the operating-system level, asynchronous hardware and software events interrupt the current context, and deferred work separates what must be handled urgently from what can wait; the kernel must deliver events without losing them and run the late work in a safe context. A tracepoint firing inside an interrupt handler is exactly this case, and a kprobe is reached from the `int3` exception that the probe plants. Chapter 10 owns interrupt delivery and that exception path; see [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md). This chapter consumes the invariant at the recording boundary: the per-CPU ring buffer is locked with interrupts disabled so an event can be captured from interrupt context, and the recorded context word marks whether it came from hardirq, softirq, or task context. It explains how a probe handler is reached and how the record is written, but leaves the exception dispatch and interrupt machinery to chapter 10.

Reading is the mirror image. `ring_buffer_consume()` at `kernel/trace/ring_buffer.c:6483` and `ring_buffer_read_page()` at `kernel/trace/ring_buffer.c:7271` let a reader pull the next committed record from a per-CPU buffer without touching the producer's page; the `trace_pipe` interface in tracefs uses this path to stream records to user space as they arrive. The `clock` function pointer in `struct trace_buffer` supplies the timestamp written into each event record, and the `time_stamp_abs` flag at `kernel/trace/ring_buffer.c:599` selects absolute rather than delta timestamps. Because clocks and per-CPU buffers are chosen at allocation time, changing the tracing clock after events have been recorded would make a stream undecodable — which is why the clock choice is a boot-time or early-trace decision, not something a reader can change mid-capture.

### 28.5.2 Overwrite, context, and nested events

The ring buffer supports several overwrite modes. In the default overwriting mode, a full buffer discards the oldest records; in the non-overwriting mode, new events are dropped. The `record_disabled` gate temporarily stops recording during resize or shutdown. The `trace_ctx` word in `struct trace_event_buffer` encodes the interrupt and preemption context at the time of the event, which is why a decoded record can show whether it was taken in hardirq, softirq, or task context.

Nesting is handled by the per-CPU lock and the `current_context` tracking in the ring buffer: an event taken inside a probe that itself took an event does not corrupt the buffer because the second reserve sees the in-progress commit and accounts for it. This is the machinery that makes a kprobe on a tracepoint-bearing function safe, and it is one reason kprobe events cannot be placed on ftrace functions when `CONFIG_DYNAMIC_FTRACE` is enabled — the recursion risk is real, and `CONFIG_KPROBE_EVENTS_ON_NOTRACE` at `kernel/trace/Kconfig:821-840` exists precisely to relax that protection for the few developers debugging ftrace itself.

## 28.6 Perf events

### 28.6.1 The perf_event_open system call

`perf_event_open()` is the single entry point for creating a perf event. Its syscall wrapper is `SYSCALL_DEFINE5(perf_event_open, ...)` at `kernel/events/core.c:14132`, taking a user `struct perf_event_attr`, a pid, a cpu, a group file descriptor, and flags. The declaration at lines 14125-14134 lists the attributes as event type and configuration, sample type, wakeup events, and so on. The function validates the attributes, resolves the target task if `pid` is nonzero, finds the PMU that owns the event type, allocates the event, and installs it in a file descriptor that user space can mmap and read.

`perf_event_alloc()` at `kernel/events/core.c:13573` is the allocation helper. It copies the attributes, computes the sample record size, chooses a context (per-task, per-CPU, or per-cgroup), and initializes the event's fields. The event is then added to a `struct perf_event_context` associated with the task or CPU, and enabled according to the attributes. Reading is done through a mmap'd data page that the kernel treats as a ring; no system call is needed for each sample.

### 28.6.2 PMUs, software events, and tracepoint events

A `struct pmu` describes an event source: hardware counters exposed through the x86 performance monitoring unit, software events such as context switches and page faults, tracepoint-derived events, and breakpoint events. The event type in `struct perf_event_attr` selects the PMU. When the type is a tracepoint, the kernel looks up the `struct trace_event_call` and uses the perf fields described in section 28.4.3 to register a perf callback on that event. This is how `perf record -e sched:sched_switch` works: the same tracepoint that trace-cmd can enable through `set_event` is wrapped by a perf PMU and delivered into the perf ring.

`CONFIG_PERF_EVENTS` is enabled in the reference build. There is no literal defconfig line; `arch/x86/Kconfig:317` selects it unconditionally for x86, so the perf core and its tracepoint PMU are compiled. The security model around perf is documented in `Documentation/admin-guide/perf-security.rst`: perf_event_paranoid controls whether unprivileged users may open CPU-wide or kernel events, and its default depends on the distribution. That is a runtime policy layered on top of the compiled-in subsystem, not a configuration state.

### 28.6.3 Groups, sampling, and overflow

Perf events can be grouped so that they are scheduled together and their counts are read atomically. The `group_fd` argument to `perf_event_open()` names the group leader; `move_group` at `kernel/events/core.c:14391` handles moving an event between leaders. Sampling is configured through `sample_period` or `sample_freq`; when a counter reaches its period, hardware or software raises an overflow, the kernel writes a sample record into the ring, and a wakeup may be delivered to the reader. The perf tool's familiar `record` and `report` commands are user-space consumers of this interface; the kernel side ends at the ring buffer and the file descriptor.

The objects that hold this state are worth naming because they are shared across the perf code. `struct perf_event_attr` is the user-supplied configuration copied in at the syscall boundary; it declares the event type, the sample type, the read format, the interrupt sample period, and flags such as `exclude_kernel` and `exclude_user`. `struct perf_event` at `include/linux/perf_event.h:765` is the kernel event after allocation: it carries the PMU pointer, the context, the group linkage, the ring-buffer pointer, and the callbacks used to start, stop, and read the event. `struct perf_event_context` at `include/linux/perf_event.h:1014` groups events for a task, a CPU, or a cgroup and holds the list of active events plus the timekeeping used to enable and disable them together. `struct pmu` at `include/linux/perf_event.h:330` is the operations table an event source implements: `event_init`, `add`, `del`, `start`, `stop`, and `read`. Hardware counters, software events, tracepoints, and breakpoints each provide one such table, which is why the syscall does not need a separate branch for each event family.

Group scheduling follows from this structure. Events in a group are enabled and disabled as a unit through the context, so a ratio such as instructions per cycle is computed from counts that cover the same execution interval. If the hardware cannot schedule all members of a group at once, the whole group fails to open rather than returning a partial result — the `group_fd` contract at the syscall boundary makes that a property the kernel enforces. The `perf_event_attr` read format then controls whether a read returns a single count, a group arrangement, or auxiliary data, and the mmap'd data page is separate from the ring used for samples. These layers are the reason perf can present hardware counters, tracepoints, and software events through one descriptor without the kernel growing a separate subsystem for each.

## 28.7 Kprobes and uprobes

### 28.7.1 struct kprobe and register_kprobe

A kprobe places a breakpoint at a kernel address and runs a handler when that address is reached. `struct kprobe` at `include/linux/kprobes.h:59` carries a hash node for the global table, a list node for multi-handler support, a `nmissed` counter, the probe `addr` or a `symbol_name` plus `offset`, the `pre_handler` and `post_handler` callbacks, the saved original `opcode`, a copy of the original instruction in `arch_specific_insn ainsn`, and status `flags`. The declaration `int register_kprobe(struct kprobe *p);` is at `include/linux/kprobes.h:406`; the implementation is `register_kprobe()` at `kernel/kprobes.c:2138` and is guarded by `CONFIG_KPROBES`.

Registration resolves the address, checks that the site is safe to probe, saves the original instruction, and replaces its first byte with the architecture's breakpoint instruction. On x86 the handler is reached from the `int3` path in `arch/x86/kernel/kprobes/core.c`, where `kprobe_int3_handler()` inspects the saved state and calls the pre-handler, single-steps the original instruction, and calls the post-handler. `arch_prepare_kprobe()` in the same file validates and copies the instruction. A kretprobe, built on the same mechanism, replaces the function's return address so that a handler runs on return.

The `flags` field records the probe's lifecycle. `KPROBE_FLAG_GONE`, `KPROBE_FLAG_DISABLED`, and `KPROBE_FLAG_OPTIMIZED` at `include/linux/kprobes.h:97-99` mark a breakpoint that has already fired its last notification, one that is temporarily disarmed, and one whose instruction has been replaced by an optimized jump instead of a breakpoint. The `nmissed` counter at line 66 increments when a probe could not fire because the site was in a context the kprobe core declined to handle; a rising value is the diagnostic that a probe is silently missing events. The `list` at line 63 supports several consumers on one address: the first probe saves and replaces the original instruction, and later probes join the list rather than patching again. Unregistration removes one consumer and only restores the instruction when the last one leaves.

`CONFIG_KPROBES=y` is literal at `arch/x86/configs/x86_64_defconfig:53`, so the core kprobe API is available in the reference build. This is the strongest config statement in the tracing area: unlike most of the symbols in this chapter, it has a defconfig line of its own.

### 28.7.2 Kprobe events and dynamic events

Writing a C handler and registering it is awkward for ad-hoc tracing, so the kernel exposes kprobe events through tracefs. Writing a specification to `kprobe_events` creates a dynamic trace event whose probe is a kprobe and whose fields are derived from the probed function's arguments and return value. `CONFIG_KPROBE_EVENTS` is enabled by `default y` at `kernel/trace/Kconfig:802-820` with dependencies on `CONFIG_KPROBES` and `HAVE_REGS_AND_STACK_ACCESS_API`, and it selects `TRACING`, `PROBE_EVENTS`, and `DYNAMIC_EVENTS`. The generated event is a `struct trace_event_call` with the dynamic flag set, so it flows through exactly the same ring-buffer path as a static tracepoint event.

The help text at `kernel/trace/Kconfig:818` notes that this option is also required by the `perf probe` subcommand. That is the practical link between kprobes and perf: perf-probe turns a symbol plus offset into a kprobe event, and the perf tracepoint PMU consumes it. The feature is active here because its dependencies are satisfied even though it has no literal defconfig line.

### 28.7.3 Uprobes and uprobe events

A uprobe is the user-space analogue: it places a breakpoint in a file-backed executable and runs a handler in kernel context when a process executes that instruction. The consumer interface is `struct uprobe_consumer` at `include/linux/uprobes.h:45`, and `uprobe_register()` is declared at line 209; the implementation maps an inode and offset to a uprobe and installs a breakpoint in the shared page of the executable, so every process mapping that file is affected. Reference counting in the consumer callbacks lets a tool distinguish the first and last process using the probe.

`CONFIG_ARCH_SUPPORTS_UPROBES` is `def_bool y` at `arch/x86/Kconfig:420-422`, so x86_64 qualifies. `CONFIG_UPROBE_EVENTS` has `default y` at `kernel/trace/Kconfig:841-858` and depends on `ARCH_SUPPORTS_UPROBES`, `MMU`, and `PERF_EVENTS`; it selects `UPROBES`, `PROBE_EVENTS`, `DYNAMIC_EVENTS`, and `TRACING`. All dependencies are satisfied in the reference build, so uprobes and uprobe events are enabled. Writing to the `uprobe_events` file in tracefs creates a dynamic event whose fields come from the user process's registers and stack, and that event is consumed through the same ring buffer as any other trace event.

### 28.7.4 Probes and interrupt context

A kprobe's `int3` handler runs in interrupt-like context with interrupts disabled and arbitrary kernel state possibly held. That is why kprobe handlers are heavily restricted: they must not sleep, and the core single-steps the original instruction with interrupts disabled so that another probe or an interrupt cannot interleave. The interaction with [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md) is direct: the probe is implemented as a deliberate exception at a chosen address, and the kernel's exception machinery dispatches to the kprobe handler before any fault handler sees the trap. The interaction with [Chapter 12, Synchronization](12-synchronization.md) is equally direct: the probe table is protected by a mutex during registration and read under RCU during execution, so arming a probe is a sleeping operation while hitting one is not.

## 28.8 eBPF

### 28.8.1 What eBPF is and where it lives

eBPF is a virtual machine in the kernel that runs a restricted instruction set from user-supplied programs, with the guarantee that a loaded program cannot crash the kernel or read arbitrary memory. A program is attached to a hook — a tracepoint, a kprobe, a perf event, a socket, or another BPF program — and runs when that hook fires. It can update maps, which are kernel-resident key-value stores, and it can call a limited set of helper functions. The verifier is the component that establishes the safety guarantee before any program is admitted.

This chapter owns the definition of eBPF and of the verifier. The core interpreter lives in `kernel/bpf/core.c`; program and map objects are declared in `include/linux/bpf.h`; the user interface is the `bpf()` syscall in `kernel/bpf/syscall.c`; and the verifier is `kernel/bpf/verifier.c`. The documentation entry points are `Documentation/networking/filter.rst` for the packet-filter origins and `Documentation/bpf/` for the subsystem as a whole.

### 28.8.2 The bpf() syscall and program loading

`SYSCALL_DEFINE5(bpf, int, cmd, union bpf_attr __user *, uattr, unsigned int, size, struct bpf_common_attr __user *, uattr_common, unsigned int, size_common)` at `kernel/bpf/syscall.c:6602` is the single multiplexed entry point; compared with the older three-argument form, 7.4 adds a common attribute pointer and size so that shared verifier and log parameters can be passed alongside the per-command attributes. Commands create and destroy maps, load programs, attach programs to links and hooks, and query objects. `bpf_prog_load()` at `kernel/bpf/syscall.c:2952` is the command handler for loading a program: it copies the attributes, allocates a `struct bpf_prog`, calls the verifier, and, if verification succeeds, selects the runtime (interpreter or JIT) and installs the program in a file descriptor.

`struct bpf_prog` at `include/linux/bpf.h:2013` is the loaded-program object. It holds the instruction array, the program type, the auxiliary data, and the function pointer used to invoke it. `bpf_prog_select_runtime()` in `kernel/bpf/core.c` chooses between the interpreter and a JIT-compiled body depending on `CONFIG_BPF_JIT` and the program type. In the reference build the entire syscall path is absent, so no user program can be loaded and no `struct bpf_prog` is created through this interface.

### 28.8.3 Maps, helpers, and attach types

Maps are the state that BPF programs share with user space and with each other. They are created through the same `bpf()` multiplexer and referenced by file descriptor; common types include hash tables, arrays, per-CPU arrays, and ring buffers. The map implementations named in `kernel/bpf/Makefile:11-13` — `hashtab.o`, `arraymap.o`, `lpm_trie.o`, `stackmap.o`, `ringbuf.o`, and the local-storage variants — are each compiled under `CONFIG_BPF_SYSCALL`, which is why none of them is usable in the reference build. Helpers are a fixed set of kernel functions callable from a program, enumerated by program type; the verifier checks that a program calls only helpers permitted for its type. Attach types bind a program to a hook: tracepoints, kprobes, uprobes, perf events, network interfaces, cgroups, and others.

`struct bpf_prog_aux` at `include/linux/bpf.h:1876` is the auxiliary object hanging off `struct bpf_prog`. It records the program type, the attach type, the owner, the map pointers used by the program, the function-info and line-info metadata used by the verifier and by introspection, and the link list. Keeping this data beside the immutable instruction array is what lets a program be shared across attach points while its ownership and map references are tracked separately. Program types such as socket filter, tracepoint, kprobe, and tracing define the context a program receives and the helper set it may call; a program compiled for one type cannot be attached to another without failing the type check at load time. In the reference build the core interpreter that would execute these instructions still exists in `kernel/bpf/core.c`, but there is no syscall path to create a program and no verifier to admit one, so the interpreter is effectively reachable only by other in-tree kernel users of classic BPF.

The tracing-relevant attach types are gated in this build. `CONFIG_BPF_EVENTS` at `kernel/trace/Kconfig:873-881` has `default y`, but it depends on `CONFIG_BPF_SYSCALL` and on `(KPROBE_EVENTS || UPROBE_EVENTS) && PERF_EVENTS`. Because `CONFIG_BPF_SYSCALL` is NOT SET, the dependency fails and `CONFIG_BPF_EVENTS` is NOT SET despite the default — a classic trap in which a `default y` does not survive a missing dependency. `CONFIG_BPF_KPROBE_OVERRIDE` at `kernel/trace/Kconfig:888-896` is `default n` and depends on `BPF_EVENTS` and `FUNCTION_ERROR_INJECTION`, so it is also NOT SET. `CONFIG_BPF_UNPRIV_DEFAULT_OFF` is only meaningful when `CONFIG_BPF_SYSCALL` is on; it is not an active reference policy here.

## 28.9 The verifier

### 28.9.1 struct bpf_verifier_env

The verifier's working state is `struct bpf_verifier_env` at `include/linux/bpf_verifier.h:1074`. The comment at `kernel/bpf/verifier.c:24022-24024` states that there is one environment per `bpf_check()` call. Its fields include the current and previous instruction indices, the `struct bpf_prog` being verified, the program-type-specific `bpf_verifier_ops`, a stack of `struct bpf_verifier_state` objects to process, the current state, arrays of `explored_states` used for search pruning, lists of maps and BTF objects used by the program, a `strict_alignment` flag, capability flags such as `bpf_capable` and `allow_ptr_leaks`, the `bpf_verifier_log` used to report errors, subprogram information, and a `cfg` substructure holding instruction-state and stack arrays. The structure is deliberately allocated and freed per call because it is not small — the comment at `kernel/bpf/verifier.c:24022-24024` says so explicitly.

The state being explored is `struct bpf_verifier_state` at `include/linux/bpf_verifier.h:483`. It holds an array of `struct bpf_func_state` frames for the call stack, a parent pointer forming a state tree, acquired reference states, and a `branches` count. The comment at `include/linux/bpf_verifier.h:485-505` describes how the tree grows: a conditional instruction forks a state, one path is pushed for later exploration, and the parent records two branches. A state is considered safe when all paths from it reach `bpf_exit` or are pruned as equivalent to an already-explored state.

### 28.9.2 bpf_check and the verification phases

`bpf_check()` at `kernel/bpf/verifier.c:24008` is the verifier entry point called from `bpf_prog_load()` at `kernel/bpf/syscall.c:3174`. It allocates the environment, initializes `insn_aux_data`, and runs a sequence of passes. CFG validation moved into its own translation unit in 7.4: `bpf_check_cfg()` at `kernel/bpf/cfg.c:675` (called at `kernel/bpf/verifier.c:24169`) checks that the control-flow graph has no unreachable instructions, no jumps into the middle of another instruction, and no falling off the end of the program. Later passes walk the graph instruction by instruction through `do_check()` at `kernel/bpf/verifier.c:20647`, which drives `do_check_insn()` at `kernel/bpf/verifier.c:20360` and shares work across subprograms through `do_check_common()` at `kernel/bpf/verifier.c:21913`, `do_check_subprogs()` at `kernel/bpf/verifier.c:22110`, and `do_check_main()` at `kernel/bpf/verifier.c:22164`; `bpf_check()` calls `do_check_main()` and `do_check_subprogs()` at `kernel/bpf/verifier.c:24241-24242`. The 7.4 pipeline surrounds those abstract-execution passes with analyses that would be out of place in a simple CFG walk: CO-RE relocations are applied at line 24128 before instruction layout is validated, subprograms and BTF are prepared at lines 24123-24146, `check_and_resolve_insns()` and `resolve_func_ptrs()` run at lines 24149 and 24154, `bpf_check_cfg()` validates the CFG at line 24169, and `check_unwind_insns()` at line 24173 validates the new unwind instructions before `bpf_compute_postorder()` and loop discovery. After the main pass, fixups such as `check_max_stack_depth()` at line 24261, `bpf_optimize_bpf_loop()` at line 24265, and `bpf_convert_ctx_accesses()` at line 24281 rewrite the instruction stream before the program is accepted.

During the walk, the verifier tracks the type and value range of every register and every stack slot at every instruction. Pointer types carry their region (map value, stack, packet, context) and offset bounds; arithmetic on a pointer updates the bounds; a helper call checks its argument types against the program type's helper prototype. A branch creates two states and both are explored. When a state is reached that is equivalent to one already explored, the verifier prunes it using the `explored_states` table. If two paths reach the same instruction with different register types, the instruction is rejected unless the types can be merged safely. At the end, the verifier substitutes map and BTF references, records the result in `insn_aux_data`, and returns zero on success or a negative error with a log message in `bpf_verifier_log`.

### 28.9.3 Verification pipeline diagram

```mermaid
flowchart TB
    U["user program: instructions + program type"] -->|"bpf() BPF_PROG_LOAD"| S["bpf_prog_load kernel/bpf/syscall.c"]
    S --> E["allocate struct bpf_verifier_env<br/>one per bpf_check call"]
    E --> C["bpf_check kernel/bpf/verifier.c"]
    C --> CFG["check_cfg: control-flow graph<br/>no unreachable insns, no bad jumps"]
    CFG -->|"invalid CFG"| REJ["reject with verifier log"]
    CFG -->|"valid CFG"| SUB["split subprograms<br/>do_check_subprogs / do_check_main"]
    SUB --> WALK["do_check / do_check_insn: abstract execution"]
    WALK --> REG["track register types, pointer bounds,<br/>stack slots, reference state"]
    REG --> HELPER["check helper arguments<br/>against program-type prototypes"]
    REG --> BR["branch: fork child states"]
    BR --> PRUNE{"state equivalent to<br/>an explored state?"}
    PRUNE -->|"yes"| CUT["prune this path"]
    PRUNE -->|"no"| WALK
    HELPER -->|"type or range violation"| REJ
    HELPER -->|"arguments valid"| WALK
    CUT --> DONE["all paths exit or pruned"]
    WALK --> DONE
    DONE --> FIX["fixup map / BTF references<br/>populate insn_aux_data"]
    FIX --> OK["verified: select runtime<br/>interpreter or JIT"]
    OK --> PROG["struct bpf_prog installed"]
    REJ --> FAIL["load fails, no program created"]
    classDef off stroke-dasharray: 5 5;
    class U,S,E,C,CFG,SUB,WALK,REG,HELPER,BR,PRUNE,CUT,DONE,FIX,OK,PROG,REJ,FAIL off;
```

The dashed styling marks the whole pipeline as owned-but-gated in this reference build: every function and structure named above exists in the tree, but `kernel/bpf/Makefile:9` adds `verifier.o` only under `CONFIG_BPF_SYSCALL`, which is NOT SET here. The design is still worth understanding in full because it defines the safety contract that later chapters and other configurations depend on, and because the verifier is the clearest example in the kernel of a static analyzer that must terminate on arbitrary input.

### 28.9.4 Why the verifier must terminate

The verifier cannot simply run a program to find out whether it is safe. It must decide safety for all inputs before execution, and it must do so in bounded time. The bound comes from two design choices. First, the abstract state is finite: registers have types and bounded ranges, and the stack has a fixed depth. Second, pruning at `explored_states` prevents the state tree from growing without limit when a program contains loops. A loop that makes no new state change is cut off; a loop that does change state eventually either terminates or exceeds the instruction-complexity limit. The `pass_cnt` and complexity counters in `struct bpf_verifier_env` record this work. This is why the verifier is a pipeline rather than a single check, and why its log is often the only way to understand a rejected program.

Four 7.4 verifier capabilities make that bounded-termination story concrete. First, loop verification uses scalar evolution (SCEV): `bpf_init_scev()` at `kernel/bpf/verifier.c:24227` and `bpf_compute_scev()` at `kernel/bpf/verifier.c:24231` derive closed-form trip counts and register evolution for loops, using the SCEV register space defined by `BPF_SCEV_REGS_NUM` at `include/linux/bpf_verifier.h:345` (r0 through r10 plus every stack slot of a frame) and the iteration bounds recorded in `struct bpf_loop_iters` at `include/linux/bpf_verifier.h:347`. That lets the verifier reason about a loop's bound instead of merely unrolling or rejecting it. Second, `callx` is an indirect call to the address of a static BPF subprogram held in a register; `check_func_callx()` at `kernel/bpf/verifier.c:11746` requires a `PTR_TO_FUNC` value and a JIT (the interpreter has no `callx` support at `kernel/bpf/verifier.c:7093`), and `record_callx_edge()` at `kernel/bpf/verifier.c:3422` records caller-to-callee edges in `env->callx_edges` so that later `sort_subprogs_topo()` at `kernel/bpf/verifier.c:24246` can reject recursion through indirect edges and bound maximum stack depth; tail calls are disallowed inside `callx` callees (`kernel/bpf/verifier.c:6004`). Third, `unwind_goto` and `unwind_exit` give subprograms a structured early-exit channel: as the comment at `kernel/bpf/verifier.c:3451-3454` explains, `call foo; unwind_goto pad` transfers control to the pad when `foo` returns via `unwind_exit`, JITs emit no branch for `unwind_goto` because `unwind_exit` locates the pad by its return address, and `check_unwind_insns()` at `kernel/bpf/verifier.c:3456` enforces that the `unwind_goto` immediately follows the call and that no other instruction jumps to it. Fourth, the BPF stack budget is now 2 KiB on x86-64 when the JIT supports it: `MAX_BPF_STACK` remains 512 bytes for the interpreter at `include/linux/filter.h:100`, while `MAX_BPF_STACK_JIT` is 2048 at `include/linux/filter.h:105`, and `bpf_prog_stack_limit()` at `include/linux/bpf_verifier.h:1457-1464` returns the larger limit only for a JIT-requested, non-offloaded program whose JIT supports both large frames and subprogram tail calls, with `bpf_check()` initializing `env->stack_limit` at `kernel/bpf/verifier.c:24032` and falling back to 512 bytes for datapath-reentrant programs at lines 24033-24034.

The per-register abstract value is `struct bpf_reg_state`, used throughout `kernel/bpf/verifier.c`. It combines a base type — uninitialized, scalar, pointer to a map value, pointer to the stack, pointer to packet data, or pointer to a program context — with signed and unsigned bounds and, for pointers, an identifying object and a fixed offset. A scalar arithmetic operation widens the bounds; a pointer arithmetic operation adjusts the offset and checks that the result stays within the referenced object. A branch narrows the bounds on each arm by the condition that selected it, which is what lets a program prove that a runtime index is in range before using it to read a map value. The verifier rejects a program when it cannot prove a bound, rather than trusting a comment or a runtime check it cannot see.

Error reporting is carried by `struct bpf_verifier_log` in `struct bpf_verifier_env`. When a check fails, the verifier records an instruction index, an error message, and often the register state at that point, then returns a negative errno to `bpf_prog_load()`. The `log_buf` and `log_level` requested by user space control how much detail is copied back; the `bpf()` command `BPF_PROG_LOAD` accepts a log buffer precisely so that a rejected program can be debugged. This reporting path is part of the verifier's design contract, not an optional diagnostic: a safety checker that could only say "no" would be unusable in practice. In this reference build none of it runs, because `kernel/bpf/Makefile:9` gates `verifier.o` on `CONFIG_BPF_SYSCALL`, but the artifact is documented here as the owning definition for configurations that do enable it and for the chapters that refer to verifier behavior.

## 28.10 tracefs and trace-cmd

### 28.10.1 The tracefs control surface

tracefs is the filesystem through which tracing is configured. Its constructors are `tracefs_create_file()` and `tracefs_create_dir()` at `fs/tracefs/inode.c:612` and `fs/tracefs/inode.c:699`. The tracing core and the event layer populate a hierarchy of directories, one per event system, with files for enabling events, listing formats, and reading the trace. The `TRACEFS_AUTOMOUNT_DEPRECATED` option at `kernel/trace/Kconfig:221-224` records the transition from the old debugfs path to the dedicated mount; the help text at lines 226-232 says the tracing interface moved in 2015 and the old debug mount will be removed.

Reading a tracefs file is often a kernel call, not a cached read. The `trace` file formats the current ring-buffer contents using each event's `print_fmt`; the `trace_pipe` file blocks and streams records as they arrive; the `set_event` file registers or unregisters events on write; the `kprobe_events` and `uprobe_events` files create dynamic events. Because these operations touch kernel state, tracefs is typically mounted with restrictive permissions, and the same runtime policy question — who may read or write — is separate from the build-time question of which files exist.

### 28.10.2 trace-cmd as a consumer

`trace-cmd` is a user-space tool that drives tracefs. Its `record` command enables a chosen set of events, reads `trace_pipe`, and writes a compact binary file; its `report` command decodes that file using the event formats. It does not contain kernel instrumentation of its own: every event it reports was produced by a tracepoint, a dynamic probe, or a perf event in the kernel, formatted through the mechanisms in this chapter. That is why it belongs in this chapter as framing rather than as a separate kernel mechanism.

The same framing applies to the `perf` tool, which uses `perf_event_open()` instead of tracefs for most of its work, and to `bpftrace` and libbpf, which use the `bpf()` syscall. In the reference build, trace-cmd and perf are fully usable against the kernel; bpftrace and libbpf cannot load programs because `CONFIG_BPF_SYSCALL` is NOT SET. The tooling landscape therefore splits exactly along the configuration boundary described in section 28.1.2.

## 28.11 Crash and panic diagnostics

### 28.11.1 panic and kmsg_dump

When the kernel reaches an unrecoverable state, the observability problem changes: the goal is no longer to stream events but to preserve the last state before the machine stops. `panic()` at `kernel/panic.c:782` is the entry point. It takes the panic lock so that only one CPU proceeds, disables other CPUs through `panic_other_cpus_shutdown()` at `kernel/panic.c:559`, prints the panic message and a stack trace, and calls into the crash-dump path. The `crash_kexec_post_notifiers` variable at `kernel/panic.c:64` controls whether notifier chains run before the crash kernel is invoked; the logic at `kernel/panic.c:676-707` decides whether to call `__crash_kexec()` directly or to shut down other CPUs and run notifiers first.

`kmsg_dump()` in `kernel/printk/printk.c` gives registered dumpers access to the kernel message buffer before the machine dies. It is called from several exit paths including panic, oops, and reboot, and it iterates a list of registered `struct kmsg_dumper` objects declared in `include/linux/kmsg_dump.h`. A dumper registers with `kmsg_dump_register()` in `kernel/printk/printk.c` and supplies a `dump` callback that receives the buffer and a `struct kmsg_dump_detail`; the reason is encoded in the `enum kmsg_dump_reason` values at `include/linux/kmsg_dump.h:23-30` — `KMSG_DUMP_PANIC`, `KMSG_DUMP_OOPS`, `KMSG_DUMP_EMERG`, `KMSG_DUMP_SHUTDOWN`, and `KMSG_DUMP_UNDEF`. The comment at `include/linux/kmsg_dump.h:19-21` notes that an oops is not dumped by default unless `printk.always_kmsg_dump` is set, which keeps a minor fault from overwriting a more serious record already saved in persistent storage. This is the interface that pstore uses to save the last console messages into a persistent region. The interaction with [Chapter 12, Synchronization](12-synchronization.md) is that the panic path deliberately avoids normal locking — locks may be held by the CPU that faulted — and uses an atomic panicker election instead.

### 28.11.2 kdump, kexec, and pstore

`CONFIG_KEXEC` and `CONFIG_CRASH_DUMP` allow a second kernel to be loaded into reserved memory at boot and invoked on panic. The reserved area is named by the `crashkernel` boot parameter, and `__crash_kexec()` in `kernel/panic.c` transitions into that kernel without going through firmware. The captured kernel can then write a `vmcore` image containing the crashed kernel's memory, which user space analyzes with tools outside this chapter's scope. pstore uses a different, smaller channel: it stores console messages and occasionally a compressed oops in a persistent filesystem region such as EFI variable storage or ACPI ERST, so that a reboot can recover them without a full second kernel.

The sequence on a real failure is worth stating in order. The faulting CPU calls `panic()`, which prints the reason, elects one CPU to continue, and stops the others. If `crash_kexec_post_notifiers` is false, `__crash_kexec()` is invoked before notifier chains at `kernel/panic.c:676-681`; if it is true, notifiers run first so that additional drivers can record state before the transition. A kmsg dump may run as part of that sequence, giving pstore a chance to save the console tail. When the crash kernel starts, it sees the reserved memory region and user space extracts a `vmcore` from it. The ordering is a policy choice with a trade-off: running notifiers first can capture more device-specific state, but a notifier that hangs prevents the crash kernel from ever starting.

These mechanisms are framed here rather than traced through their full source because they are a distinct branch of observability: they answer "why did it go wrong?" when the running kernel can no longer answer anything. Their configuration is separate from the tracing symbols in section 28.15; a kernel can have tracepoints and perf events enabled without a crash kernel, and vice versa. What they share with the rest of this chapter is the principle that evidence must be recorded before it is lost — in the ring buffer during normal operation, in the kmsg buffer and persistent storage during failure.

## 28.12 Interactions with other subsystems

### 28.12.1 Synchronization

[Chapter 12, Synchronization](12-synchronization.md) owns the primitives used throughout this chapter. `register_ftrace_function()` takes `ftrace_lock` and the directmutex, kprobe registration takes `kprobe_mutex`, and the ring buffer uses a per-CPU lock taken with interrupts disabled. The trace-event registry uses RCU for probe-array publication, and the ftrace ops list uses raw RCU dereferences with leaked removals. None of these primitives is re-derived here; this chapter states only where each is used and why the context permits it. The panic path is the exception that proves the rule: it deliberately avoids normal locking because the locking state at failure is untrustworthy.

### 28.12.2 Interrupts and exceptions

[Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md) owns the exception delivery path that kprobes and uprobes hijack. A kprobe replaces an instruction with `int3`, and the x86 handler `kprobe_int3_handler()` in `arch/x86/kernel/kprobes/core.c` runs from the exception path. The ring buffer accepts records from interrupt context because tracepoints are placed in hardirq and softirq handlers, and the perf overflow path is driven by a hardware interrupt. The interaction is one-way: tracing consumes the interrupt machinery and does not change its dispatch rules.

### 28.12.3 File I/O and io_uring observability

[Chapter 22, File I/O and io_uring](22-file-io-and-io-uring.md) owns the I/O model that this chapter observes. `CONFIG_IO_URING` is enabled (`default y`) in the reference build, so io_uring rings exist and can be instrumented through the tracepoints in the io_uring subsystem, through kprobe events placed on ring functions, and through perf events on the block layer. This chapter does not describe how a submission queue entry becomes a request; it describes how a tracepoint or probe on that path becomes a record. The observability question — which tracepoint to enable, how to decode its format, and where the record lands — is answered here; the I/O question is answered in chapter 22.

### 28.12.4 Security and the rest of the book

[Chapter 27, Security and hardening](27-security-and-hardening.md) owns the LSM hooks and audit path. Security events such as `security_*` hook outcomes can be traced through the same tracefs and perf interfaces described here, but the decisions they record belong to chapter 27. [Chapter 29, Virtualization](29-virtualization.md) owns the guest execution model that a host-side perf event or kprobe may observe; [Chapter 30, Modules and livepatch](30-modules-and-livepatch.md) owns the module loading that a verifier-gated BPF program could otherwise patch. Each of those chapters links back here for the mechanism and does not duplicate the event flow.

## 28.13 Then and now

> **Then and now:** The 2.6-era picture of kernel observability centered on `printk`, the OProfile sampler, relay channels, and per-tracer files under debugfs; instrumenting an arbitrary function usually meant patching a breakpoint by hand and decoding a tracer-specific binary format. Linux 7.4 keeps the low-level primitives but replaces the surrounding model with a unified trace-event layer, a shared per-CPU ring buffer, static-key tracepoints that are nearly free when disabled, kprobe and uprobe events registered through tracefs, and one perf system call for both hardware and software events. The old navigation anchors — relay as the general event transport, debugfs as the tracing home, and ad-hoc per-tracer formats — should not be used to read this tree. The structures named in this chapter, from `struct trace_event_call` to `struct trace_buffer`, are the ones that exist now.

## 28.14 The later-kernel boundary

The control flow above is stated for the 7.4 source tree. Later-kernel observations are isolated below so that a reader never mistakes a subsequent feature for a field or option in this tree. The separation is a source-fidelity rule: a book whose authority is one kernel version must not send the reader looking for a branch that does not exist in the code being described.

> **Since 7.4:** The 7.4 baseline already carries a substantially deeper verifier than the old picture of bounded abstract interpretation: CFG checking lives in `bpf_check_cfg()` at `kernel/bpf/cfg.c:675`, SCEV loop analysis runs at `kernel/bpf/verifier.c:24227-24231`, indirect `callx` edges are recorded at `kernel/bpf/verifier.c:3422`, unwind instructions are validated at `kernel/bpf/verifier.c:3456`, and a JIT-capable x86-64 build can reach a 2 KiB BPF stack through `bpf_prog_stack_limit()` at `include/linux/bpf_verifier.h:1457`. A reader moving to a later kernel should expect those mechanisms to keep expanding along the same axes — richer program and attach types, broader verifier analyses, and new dynamic-event facilities — and should re-check the current `bpf()` syscall signature, `kernel/bpf/verifier.c`, and `kernel/trace/Kconfig` instead of assuming that 7.4 line numbers are stable. What remains durable is the split between a narrow event source, a uniform formatted record, a per-CPU buffer, and a user-space consumer, with a verifier guarding admission before any program runs.

## 28.15 Configuration labels and reference states

The table records the exact symbols and states used in this chapter. States combine the upstream defconfig with Kconfig defaults and select chains where the defconfig has no line. Three categories are kept separate: a literal `=y` line in the defconfig; a `default y` in Kconfig with satisfied dependencies; and a defaultless bool that is absent from the defconfig and NOT SET unless another symbol selects it. Mixing them produces the common errors in this area — claiming a feature is absent because its symbol is not in the defconfig, or claiming it is usable because its source file exists.

| Symbol | State in reference x86_64 build | Evidence and consequence |
| --- | --- | --- |
| `CONFIG_DEBUG_KERNEL` | `=y` | `arch/x86/configs/x86_64_defconfig:264` |
| `CONFIG_FTRACE` | enabled by `default y if DEBUG_KERNEL` | `kernel/trace/Kconfig:212-215`; no literal defconfig line; tracing framework compiled |
| `CONFIG_FUNCTION_TRACER` | NOT SET | defaultless bool at `kernel/trace/Kconfig:243-261`; absent from defconfig; no select chain |
| `CONFIG_DYNAMIC_FTRACE` | NOT SET | prerequisite `FUNCTION_TRACER` absent; no function patching in this build |
| `CONFIG_FUNCTION_GRAPH_TRACER` | NOT SET | prerequisite `FUNCTION_TRACER` absent; no graph tracing in this build |
| `CONFIG_FPROBE` | NOT SET | prerequisite `FUNCTION_TRACER` absent |
| `CONFIG_TRACING` | enabled by select chain | `kernel/trace/Kconfig:187-197`; selected by `GENERIC_TRACER` at `kernel/trace/Kconfig:198-200`, which `CONFIG_BLK_DEV_IO_TRACE` selects at `kernel/trace/Kconfig:739-746` |
| `CONFIG_TRACEPOINTS` | enabled by select | `kernel/trace/Kconfig:191`; also selected at `kernel/trace/Kconfig:745`; no literal defconfig line |
| `CONFIG_RING_BUFFER` | enabled by select | `kernel/trace/Kconfig:189`; no literal defconfig line |
| `CONFIG_BLK_DEV_IO_TRACE` | `=y` | `arch/x86/configs/x86_64_defconfig:269`; selects `TRACEPOINTS` and `GENERIC_TRACER` at `kernel/trace/Kconfig:745-746` |
| `CONFIG_KPROBES` | `=y` | `arch/x86/configs/x86_64_defconfig:53`; core kprobe API compiled |
| `CONFIG_KPROBE_EVENTS` | enabled by `default y` | `kernel/trace/Kconfig:802-820`; depends on `KPROBES` and `HAVE_REGS_AND_STACK_ACCESS_API`; selects `TRACING`, `PROBE_EVENTS`, `DYNAMIC_EVENTS` |
| `CONFIG_PERF_EVENTS` | enabled by architecture select | `arch/x86/Kconfig:317`; no literal defconfig line; perf core compiled |
| `CONFIG_ARCH_SUPPORTS_UPROBES` | enabled by `def_bool y` | `arch/x86/Kconfig:420-422` |
| `CONFIG_UPROBE_EVENTS` | enabled by `default y` | `kernel/trace/Kconfig:841-858`; depends on `ARCH_SUPPORTS_UPROBES`, `MMU`, `PERF_EVENTS`; selects `UPROBES`, `PROBE_EVENTS`, `DYNAMIC_EVENTS`, `TRACING` |
| `CONFIG_EPROBE_EVENTS` | enabled by `default y` | `kernel/trace/Kconfig:859-872`; depends on `TRACING` and `HAVE_REGS_AND_STACK_ACCESS_API` |
| `CONFIG_BPF` | enabled by select | `net/Kconfig:6-10` selected by `CONFIG_NET=y` at `arch/x86/configs/x86_64_defconfig:63`; no literal defconfig line; core BPF support compiled |
| `CONFIG_BPF_SYSCALL` | NOT SET | `default n` at `kernel/bpf/Kconfig:31-41`; absent from defconfig; only select is `AF_KCM` at `net/kcm/Kconfig:3-11`, and `CONFIG_AF_KCM` is absent; `bpf()` syscall and verifier not compiled |
| `CONFIG_BPF_JIT` | NOT SET | defaultless bool at `kernel/bpf/Kconfig:46-61`; absent from defconfig; no satisfied select chain; no JIT |
| `CONFIG_BPF_EVENTS` | NOT SET | `default y` at `kernel/trace/Kconfig:873-881` defeated by dependency on `CONFIG_BPF_SYSCALL`; no BPF attach to kprobe/uprobe/tracepoint events |
| `CONFIG_BPF_KPROBE_OVERRIDE` | NOT SET | `default n` at `kernel/trace/Kconfig:888-896`; also depends on `BPF_EVENTS` and `FUNCTION_ERROR_INJECTION` |
| `CONFIG_BPF_UNPRIV_DEFAULT_OFF` | not applicable here | relevant only when `CONFIG_BPF_SYSCALL` is enabled; not an active reference policy |

The active set is therefore clear. Static tracepoints, trace events, the per-CPU ring buffer, kprobes, kprobe events, uprobes, uprobe events, perf events, and the panic/kmsg path are all compiled and reachable. The ftrace control framework is compiled, but the function-graph and dynamic-patching consumers are not. eBPF core support is compiled because networking selects it, yet the syscall, the verifier, the JIT, and BPF event attachment are all gated off. A reader who wants to load a BPF program on this reference build cannot; a reader who wants to trace a tracepoint with trace-cmd or perf can. Runtime controls such as `tracefs` permissions and `perf_event_paranoid` are policies layered on top of these build states and do not change the table.

Two traps deserve emphasis. First, `CONFIG_BPF` and `CONFIG_BPF_SYSCALL` are different symbols with different states: the first is selected by networking and is on, while the second is default-off and absent, so the verifier object at `kernel/bpf/Makefile:9` is not built. Second, `CONFIG_BPF_EVENTS` has `default y` but is still NOT SET because Kconfig defaults cannot override an unsatisfied dependency; the same pattern would make a careless reader claim that BPF attach is available. The configuration table describes what is built, not what every boot enables, and it is the authority for every config claim in this chapter.

## 28.16 Further reading

- `Documentation/trace/ftrace.rst` — the framework-level description of ftrace and its control files.
- `Documentation/trace/tracepoints.rst` — the static tracepoint design and how to define and use tracepoints.
- `Documentation/trace/kprobetrace.rst` — the kprobe-event interface and field syntax.
- `Documentation/trace/uprobetracer.rst` — the uprobe-event interface for user-space probing.
- `Documentation/networking/filter.rst` — the packet-filter origins of BPF and the classic BPF instruction set.
- `Documentation/bpf/` — the subsystem documentation index for eBPF programs, maps, helpers, and tooling.
- `Documentation/admin-guide/perf-security.rst` — the runtime security policy around perf events.
- `kernel/trace/ftrace.c`, `kernel/trace/trace_events.c`, `kernel/trace/ring_buffer.c`, `kernel/tracepoint.c`, `kernel/events/core.c`, `kernel/kprobes.c`, `kernel/bpf/syscall.c`, `kernel/bpf/verifier.c`, `kernel/panic.c`, `fs/tracefs/inode.c`, `include/linux/ftrace.h`, `include/linux/tracepoint-defs.h`, `include/linux/trace_events.h`, `include/linux/bpf.h`, `include/linux/bpf_verifier.h`, `include/linux/kprobes.h`, `include/linux/uprobes.h`, and `kernel/bpf/Makefile` — the source anchors used throughout this chapter.
