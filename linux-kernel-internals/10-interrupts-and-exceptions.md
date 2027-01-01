# Chapter 10: Interrupts and exceptions

This chapter follows an event from the moment a device or the CPU raises it, through the interrupt descriptor table and interrupt controllers, into a hardirq handler and optional threaded handler, and out through softirqs, tasklets, and workqueues back to process context. This chapter owns invariant C5, asynchronous events and deferred work, and links to the owners of the other invariants it consumes: C3 in [Chapter 5, Scheduling](05-scheduling.md) and C6 in [Chapter 12, Synchronization](12-synchronization.md).

Validated against: Linux 7.4 (x86_64)

## 10.1 Exceptions and interrupts: two streams through one door

A general-purpose operating system has to respond to events that are not caused by the instruction currently executing. A disk finishes a transfer, a network card receives a packet, a timer expires, a keyboard key is pressed, or the hardware detects a condition that makes the current instruction impossible to complete. None of these events fit the ordinary model of a program calling a function and receiving a return value. They arrive asynchronously with respect to user code, they must be serviced with bounded latency, and they must not corrupt the state of the code they interrupted. The kernel's interrupt and exception machinery is the set of conventions that makes this possible.

> **Concept owner (C5):** Hardware and software events arrive without waiting for the current context to finish; the operating system must interrupt that context to handle urgent work immediately and defer less urgent work to a later, safer point. The 7.4 interrupt delivery and deferral machinery below implements this invariant.

The design problem splits into two halves. The first half is **delivery**: how does the machine find the right handler, and how does it arrange a safe execution environment for that handler? The second half is **deferral**: how much work may be done in the environment the hardware gave us, and where does the rest of it go? Almost every structure and function in this chapter exists to answer one of those two questions. The delivery half is dominated by the interrupt descriptor table (IDT), the local APIC, the I/O APIC, message-signaled interrupts, and irq domains. The deferral half is dominated by threaded interrupts, softirqs, tasklets, and workqueues.

The x86-64 architecture delivers both synchronous exceptions and asynchronous interrupts through the same hardware table. Chapter 2 established the descriptor model: the IDT is an array of 256 `gate_desc` entries, a vector is an index into it, a gate can select an interrupt stack through the `ist` field of its `struct idt_bits`, and an interrupt gate clears interrupts on entry while a trap gate does not. This chapter does not re-derive those facts. What it adds is the software layer above the gate: which vectors are reserved for exceptions, which are handed to the local APIC, which are system vectors used for interprocessor interrupts, and how a device vector is resolved to a Linux irq number and a driver callback.

A **synchronous exception** is caused by the instruction stream itself. A page fault, a general-protection fault, an invalid opcode, or a breakpoint all report a return address that describes where execution stopped. Some push an error code and some do not, which is why the entry stubs are generated per vector. A **maskable hardware interrupt** is raised by an external device through an interrupt controller and is delivered at an instruction boundary chosen by the processor. A **non-maskable interrupt** (NMI) is a separate hardware signal that cannot be suppressed by the normal interrupt-enable flag. The kernel uses the same `struct pt_regs` frame for all three, with `orig_ax` carrying the vector on device-interrupt entry, but it treats their nesting and exit rules very differently.

The practical consequence is that interrupt context is a distinct execution environment. It has no user process behind it, cannot sleep, cannot be preempted by the scheduler in the ordinary way, and runs on a dedicated stack on x86-64. A handler that needs to allocate memory with `GFP_KERNEL`, take a mutex, or wait for I/O must move that work to a context where those operations are legal. The entire deferral half of this chapter is an answer to that constraint.

### 10.1.1 A vocabulary that fixes the layers

The kernel uses a small set of names for the layers between a device and a driver, and confusing them makes the code hard to read.

- A **vector** is the hardware number, 0 through 255, used to index the IDT. Vectors are a per-CPU x86 resource, allocated by `arch/x86/kernel/apic/vector.c`.
- A **hwirq** is a hardware interrupt number local to an interrupt domain. It is meaningful only together with the domain that owns it.
- An **irq**, often written `virq` in domain code, is the Linux-wide software number used by `request_irq()`, `/proc/interrupts`, and the generic irq core. It is the stable name a driver sees.
- An **irq chip** is the software object that masks, unmasks, acknowledges, and end-of-interrupt's a controller. It is represented by `struct irq_chip`.
- An **irq domain** translates a hwirq into an irq and binds it to a chip. It is represented by `struct irq_domain`.
- A **flow handler** is the generic function that decides when to mask, acknowledge, and end an interrupt based on its trigger type. `handle_fasteoi_irq()` and `handle_edge_irq()` are flow handlers.
- An **action** is one driver's registration on an irq line. Multiple actions may share a line, and they are chained through `struct irqaction`.

Keeping vector, hwirq, and irq separate is essential on x86-64. A single MSI-X device may expose many vectors; an I/O APIC pin has a global system interrupt number; a hierarchical domain may translate that number through an interrupt-remapping layer before assigning a local APIC vector. The same physical event can therefore have three different numbers at three different layers at the same time.

### 10.1.2 Where this chapter fits

This chapter consumes the hardware exception model of [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md), including the IDT descriptor layout, `struct pt_regs`, the interrupt stack table, and the distinction between faults, traps, and interrupts. Chapter 2 describes how FRED is configured as an alternative to IDT delivery; this chapter describes the delivery path itself once either mechanism is active.

This chapter produces the canonical names used elsewhere in the book. `request_irq()`, `struct irq_desc`, `handle_fasteoi_irq()`, `irq_exit_rcu()`, `raise_softirq()`, `queue_work()`, and `tasklet_schedule()` are the anchors that later chapters refer to when they need to describe how a subsystem gets wakeups or defers completion. Timer interrupt expiry is owned by [Chapter 11, Time and timers](11-time-and-timers.md); this chapter stops at the delivery of a timer vector and does not describe timer wheels or hrtimers. Locking and memory-ordering rules that apply to softirq and workqueue code are owned by [Chapter 12, Synchronization](12-synchronization.md). Block I/O completion through softirqs is owned by [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md). The device-model side of irq allocation and the driver binding sequence are owned by [Chapter 23, Device model and drivers](23-device-model-and-drivers.md). Userspace-visible interrupt and NMI tracing is owned by [Chapter 28, Tracing and observability](28-tracing-and-observability.md). Virtualization-specific interrupt injection is owned by [Chapter 29, Virtualization](29-virtualization.md).

The ownership boundary is strict in one direction. This chapter describes how an interrupt is delivered and how kernel work is deferred. It does not decide which device should receive an interrupt, which block request completed, which timer expired, or which lock protects a shared object. Those decisions live in the owning chapters; the mechanisms described here are the substrate they run on.

### 10.1.3 The interrupt path at a glance

The diagram below is the end-to-end path for a normal device interrupt on x86-64. Each box names a function or structure that is examined in detail in section 10.3.

```mermaid
flowchart TD
    A["Device asserts INTx or sends MSI/MSI-X write"] --> B{"Delivery path"}
    B -->|"INTx pin"| C["I/O APIC route entry -> local APIC vector"]
    B -->|"MSI/MSI-X"| D["Root complex / irq remapping -> local APIC vector"]
    C --> E["Local APIC sets IRR; CPU accepts vector at instruction boundary"]
    D --> E
    E --> F["IDT gate for vector: common_interrupt via irq_entries_start"]
    F --> G["common_interrupt(): set_irq_regs(), RCU check"]
    G --> H["call_irq_handler(): vector_irq[vector] -> struct irq_desc"]
    H --> I["handle_irq_desc() -> generic_handle_irq_desc() -> desc->handle_irq()"]
    I --> J["Flow handler: handle_fasteoi_irq() or handle_edge_irq()"]
    J --> K["handle_irq_event() -> __handle_irq_event_percpu()"]
    K --> L["action->handler() in hardirq context"]
    L --> M{"Return value"}
    M -->|"IRQ_HANDLED"| N["Ack / EOI the interrupt controller"]
    M -->|"IRQ_WAKE_THREAD"| O["__irq_wake_thread(): mark IRQTF_RUNTHREAD"]
    O --> N
    N --> P["local APIC EOI; irq_exit_rcu()"]
    P --> Q{"in_interrupt() and pending softirqs"}
    Q -->|"no"| R["Back to interrupted context"]
    Q -->|"yes"| S["invoke_softirq() -> __do_softirq() -> handle_softirqs()"]
    S --> R
```

The key observation is that the hardirq handler is only one short segment of this path. Before it runs, the vector must be translated to a descriptor and the flow handler must decide whether the line is enabled and whether a oneshot interrupt must be masked. After it returns, the interrupt controller must be end-of-interrupt'ed and the exit path may run softirqs. A driver author sees only the `action->handler()` box; the kernel internals are everything around it.

### 10.1.4 The three execution contexts

Kernel code runs in three broadly different contexts, and the choice of deferral mechanism is really a choice of which context should execute a piece of work.

- **Hardirq context** is entered by `irq_enter()` and left by `irq_exit()`. Interrupts are disabled at the local CPU, preemption is disabled, sleeping is forbidden, and the code runs on the hardirq stack. It is the right place for acknowledging hardware and capturing a small snapshot of device state.
- **Softirq context** runs with interrupts enabled but with bottom-half processing disabled. It is still not process context: `in_interrupt()` remains true and sleeping is forbidden, but a softirq can be interrupted by a hardirq. It is the right place for packet processing and other high-volume, non-sleeping work.
- **Process context** is the ordinary task environment. It can sleep, allocate with `GFP_KERNEL`, take mutexes, and be preempted. Threaded interrupt handlers and workqueue callbacks run here.

The diagram below shows how work moves between these contexts. It is the second required diagram and is expanded in sections 10.3.8 through 10.3.10.

```mermaid
flowchart LR
    subgraph HW["Hardirq context"]
        H1["Device handler in struct irqaction"]
        H2["ack / mask / capture state"]
        H3["return IRQ_WAKE_THREAD"]
        H4["raise_softirq() from driver or subsystem"]
    end
    subgraph TH["Threaded irq context"]
        T1["irq_thread() wakes on IRQTF_RUNTHREAD"]
        T2["irq_thread_fn() or irq_forced_thread_fn()"]
        T3["may sleep; SCHED_FIFO"]
    end
    subgraph SQ["Softirq context"]
        S1["irq_exit_rcu() calls invoke_softirq()"]
        S2["__do_softirq() -> handle_softirqs()"]
        S3["NET_RX_SOFTIRQ / TASKLET_SOFTIRQ / ..."]
        S4["ksoftirqd per-CPU thread if budget exhausted"]
    end
    subgraph WQ["Workqueue process context"]
        W1["queue_work() -> queue_work_on() -> __queue_work()"]
        W2["insert_work() into worker_pool->worklist"]
        W3["worker_thread() -> process_one_work()"]
        W4["bh_worker() via workqueue_softirq_action()"]
    end
    H1 --> H2 --> H3 --> T1 --> T2 --> T3
    H1 --> H4 --> S1 --> S2 --> S3
    S2 -->|"budget exhausted"| S4 --> S2
    S3 --> W1 --> W2 --> W3
    S3 -->|"BH workqueue"| W4 --> W3
```

Workqueues are the only one of these mechanisms whose callbacks may sleep. Softirqs and tasklets are deliberately restricted to non-sleeping work; if a softirq handler needs to block, it must hand the work to a workqueue. The `bh_worker()` path shown in the diagram is the 7.4 bridge that lets workqueues be serviced from the softirq of a tasklet action, which is why tasklets and workqueues appear together in the same figure.

### 10.1.5 The cost model and why deferral exists

Every interrupt has a cost that is not visible in the handler's source. A device interrupt forces the processor to abandon whatever instruction stream it was executing, save a register frame, possibly switch stacks, change privilege and interrupt-enable state, run the handler, restore the frame, and return. On a modern core each of those transitions touches pipeline and cache state that the interrupted program may have been relying on. At low rates the cost is negligible. At high rates — a ten-gigabit network interface receiving small packets, a storage controller completing thousands of commands per second — the transitions dominate. Deferral is the mechanism the kernel uses to keep the expensive part small.

The division of labour follows from this cost model. The hardirq handler is expected to do the minimum that only hardirq context can do: acknowledge the device, read a status register, mask a line if the trigger model requires it, and perhaps copy a small amount of data into memory that the next stage will own. Anything that needs a lock, a allocation, a complex data-structure walk, or a blocking operation belongs elsewhere. The `IRQ_WAKE_THREAD` return value and the softirq pending bits are the two ways the handler says "the rest of the work is not mine." Threaded handlers are chosen when the rest of the work may sleep; softirqs are chosen when it must not sleep but still needs to run soon and in bulk.

There is a second reason for deferral beyond raw cost: **nesting and latency**. A hardirq handler runs with local interrupts disabled, so a slow handler delays every other interrupt on that CPU, including timer and NMI-adjacent work. A softirq runs with interrupts enabled, so a hardirq can preempt it. A workqueue callback runs as a schedulable thread, so the scheduler can preempt it like any other task. Moving work down this ladder improves worst-case latency at the price of average-case latency, because the work is no longer handled immediately. The kernel's choices — the ten-restart budget in `handle_softirqs()`, the `sched_set_fifo()` call in `irq_thread()`, the concurrency limits in `struct pool_workqueue` — are all points on that trade-off.

A third reason is **locking discipline**. Code in hardirq context cannot take an ordinary mutex, because a mutex may sleep and there is no task to put to sleep. Code in softirq context cannot take a mutex either, even though it borrows a task's stack, because `in_interrupt()` is still true. This is why the descriptor lock is a `raw_spinlock_t` and why the workqueue pending bit is packed into an atomic word: both are operations that can be performed without sleeping and without a scheduler being involved. The locking rules themselves are owned by [Chapter 12, Synchronization](12-synchronization.md); the point here is that the interrupt structures are shaped by those rules.

The practical implication for reading the code is that almost every "shortcut" in the interrupt path is a deliberate latency optimization rather than an ad hoc trick. The `likely()` on the `vector_irq` fast path, the inline `generic_handle_irq_desc()`, the per-CPU softirq pending word, and the packed state in `work_struct.data` all exist to keep the common case short. The slow cases — locked reevaluation, `ksoftirqd` wakeup, worker creation — are correct but deliberately placed off the fast path.

## 10.2 Key data structures

### 10.2.1 `struct irq_desc`

`struct irq_desc` at `include/linux/irqdesc.h:81` is the central object of the generic irq layer. One descriptor exists for each Linux irq number, and it is the object that a vector lookup ultimately returns. Its fields fall into several groups.

The **dispatch group** contains `irq_flow_handler_t handle_irq`, the flow handler called by the architecture entry code, and `struct irqaction *action`, the head of the list of driver registrations. `generic_handle_irq_desc()` at `include/linux/irqdesc.h:186` is a one-line inline that calls `desc->handle_irq(desc)`. This indirection is what lets the same entry path serve level-triggered, edge-triggered, fasteoi, per-CPU, and nested interrupts: the descriptor selects the policy and the architecture code does not need to know which.

The **chip group** contains `struct irq_common_data irq_common_data` and `struct irq_data irq_data`. These are embedded by value rather than by pointer, so every descriptor carries its own translation data. `irq_data` is what is passed down to `struct irq_chip` methods; `irq_common_data` holds state shared across a hierarchy of chips, including the `struct msi_desc *msi_desc` pointer and the affinity masks.

The **state group** contains `status_use_accessors`, `core_internal_state__do_not_mess_with_it`, `depth`, `wake_depth`, and several counters. `depth` is the nesting count for `disable_irq()`; `wake_depth` is the nesting count for `irq_set_irq_wake()`. The deliberately awkward names of the first two fields are a warning that they must be accessed through helper functions, because the bits they hold have changed meaning over time. `tot_count`, `irq_count`, `last_unhandled`, and `irqs_unhandled` feed the spurious-interrupt detection in `note_interrupt()`.

The **threading group** contains `atomic_t threads_handled`, `unsigned long threads_oneshot`, `atomic_t threads_active`, and `wait_queue_head_t wait_for_threads`. These are the bookkeeping that lets `synchronize_irq()` wait until all threaded handlers for a line have finished. When a handler returns `IRQ_WAKE_THREAD`, the hardirq path increments the active count and wakes the action's thread; the exit path decrements it and wakes any waiter.

The **locking group** contains `raw_spinlock_t lock` and `struct mutex request_mutex`. The raw lock protects descriptor state in hardirq context; the mutex serializes registration and freeing, which may sleep. Separating the two is what allows `request_threaded_irq()` to allocate a thread under a sleeping lock while the hardirq path continues to use the raw lock.

Under `CONFIG_SMP`, the descriptor gains `affinity_hint`, `affinity_notify`, and optionally `pending_mask`. Under `CONFIG_SPARSE_IRQ`, it gains a `struct rcu_head` and a `struct kobject` for delayed free and sysfs representation. The reference build uses sparse irq numbering, so descriptors are allocated individually and looked up through `irq_to_desc()` at `kernel/irq/irqdesc.c:628`, rather than being a fixed array indexed by irq number.

### 10.2.2 `struct irq_data`, `struct irq_common_data`, and `struct irq_chip`

`struct irq_data` at `include/linux/irq.h:177` is the per-irq packet passed to chip methods. Its fields are `u32 mask`, a precomputed register mask; `unsigned int irq`, the Linux irq number; `irq_hw_number_t hwirq`, the hardware number within the domain; `struct irq_common_data *common`, pointing back to shared state; `struct irq_chip *chip`, the controller methods; `struct irq_domain *domain`, the translator; `struct irq_data *parent_data` under `CONFIG_IRQ_DOMAIN_HIERARCHY`; and `void *chip_data` for controller-private state.

`struct irq_common_data` at `include/linux/irq.h:150` carries `state_use_accessors`, `handler_data`, `msi_desc`, `affinity`, `effective_affinity`, and an IPI offset when generic IPI support is enabled. The `msi_desc` pointer is the bridge between a Linux irq and the MSI descriptor that describes the message written to the device. Affinity masks are `cpumask_var_t` so that the same source can compile for configurations with very large CPU counts.

`struct irq_chip` at `include/linux/irq.h:499` is a table of function pointers. The core methods are `irq_startup`, `irq_shutdown`, `irq_enable`, `irq_disable`, `irq_ack`, `irq_mask`, `irq_mask_ack`, `irq_unmask`, and `irq_eoi`. Not every chip implements every method; a flow handler calls the ones its trigger model requires. The table also has `irq_set_affinity`, `irq_retrigger`, `irq_set_type`, `irq_set_wake`, `irq_compose_msi_msg`, `irq_write_msi_msg`, `irq_set_vcpu_affinity`, and the NMI methods `irq_nmi_setup` and `irq_nmi_teardown`. The `flags` field carries `IRQCHIP_*` bits such as `IRQCHIP_EOI_IF_HANDLED`, `IRQCHIP_ONESHOT_SAFE`, and `IRQCHIP_SUPPORTS_NMI`, which modify how the generic core calls the methods.

Reading a chip method call in the source therefore requires checking two things: whether the method is present, and whether the chip's flags change when it is invoked. For example, `handle_fasteoi_irq()` at `kernel/irq/chip.c:736` calls `cond_eoi_irq()` rather than an unconditional `irq_eoi()`, and the condition is derived from the chip flags and the handler result.

### 10.2.3 `struct irqaction`

`struct irqaction` at `include/linux/interrupt.h:122` is one driver's claim on an irq line. Its primary handler is `irq_handler_t handler`, its optional threaded handler is `irq_handler_t thread_fn`, and its thread is `struct task_struct *thread`. The `dev_id` cookie is passed back to both handlers and is also the identity used by `free_irq()` to find the right action on a shared line. `next` chains multiple actions. `irq` records the Linux irq number; `flags` records the `IRQF_*` bits; `thread_flags` holds `IRQTF_*` bits such as `IRQTF_RUNTHREAD` and `IRQTF_AFFINITY`; `thread_mask` tracks which threads in a shared group are active. `secondary` is used when forced threading splits a handler into a primary stub and a secondary action. `name` supplies the `/proc/interrupts` label and `dir` points at the procfs entry.

Three flag bits are worth calling out. `IRQF_ONESHOT` at `include/linux/interrupt.h:80` tells the core to keep the line masked until the threaded handler completes, which is the standard pattern for level-triggered interrupts with a sleeping handler. `IRQF_SHARED` at `include/linux/interrupt.h:74` permits multiple actions on one line and requires a unique `dev_id`. `IRQF_COND_ONESHOT` is defined at `include/linux/interrupt.h:88`. It is added by `request_irq()` at `include/linux/interrupt.h:175` so that a legacy handler agrees to oneshot behavior when another action sharing the line has requested `IRQF_ONESHOT`.

### 10.2.4 `struct irq_domain` and `struct irq_domain_ops`

`struct irq_domain` at `include/linux/irqdomain.h:147` is the translation object between a hardware interrupt namespace and Linux irq numbers. Its `link` field places it on a global list; `name`, `ops`, and `host_data` describe the controller; `flags` records properties such as `IRQ_DOMAIN_FLAG_HIERARCHY` and `IRQ_DOMAIN_FLAG_MSI`; `mapcount` counts mappings; `root` points at the root of a hierarchy; `parent` records the parent domain; and `msi_parent_ops` supports per-device MSI domains. The reverse map is stored in `revmap`, a linear array of `struct irq_data` pointers, with `revmap_tree` for hwirqs that exceed `revmap_size`.

`struct irq_domain_ops` at `include/linux/irqdomain.h:99` defines the operations. The classic pair is `map`, called when a new virq is bound to a hwirq, and `unmap`, called when the binding is removed. `xlate` parses firmware interrupt specifiers into a hwirq and trigger type. Under hierarchy support, `alloc`, `free`, `activate`, `deactivate`, and `translate` extend the interface so that a domain can allocate resources from its parent and translate a specification rather than just parse it. The `select` and `match` operations let a firmware node choose between multiple domains attached to the same node.

Domains are why x86-64 can support I/O APIC, MSI, posted interrupts, and interrupt remapping in one generic framework. Each is a domain or a level in a domain hierarchy, and the irq number a driver sees is independent of which level performed the translation.

### 10.2.5 `struct msi_desc` and `struct msi_msg`

`struct msi_desc` at `include/linux/msi.h:183` describes one MSI or MSI-X interrupt allocated to a device. Its `irq` field is the Linux irq number, `nvec_used` is the number of vectors, `dev` points at the device, `msg` is the cached `struct msi_msg`, and `affinity` records the requested CPU mask. `msi_index` is the vector index within the device. The union at the end holds either `struct pci_msi_desc` at `include/linux/msi.h:107` for PCI-specific mask and control bits, or generic descriptor data for non-PCI MSI users. The `write_msi_msg` callback and its `write_msi_msg_data` cookie are how the MSI subsystem asks the IRQ domain to compose and write the actual message.

`struct msi_msg` at `include/linux/msi.h:61` is the hardware message itself. It contains `address_lo`, `address_hi`, and `data`, with architecture-specific unions that let x86 code interpret the fields directly. On x86-64 the address encodes the target APIC ID and the data encodes the vector; the message is a memory write to the local APIC address range, which is why MSI needs no separate interrupt line. `struct msi_dev_domain` at `include/linux/msi.h:225` holds a per-device xarray of descriptors and a pointer to a per-device `struct irq_domain`, which is how MSI-X vectors are addressed individually.

### 10.2.6 I/O APIC route entries and local APIC vector state

`struct IO_APIC_route_entry` at `arch/x86/include/asm/io_apic.h:58` is the hardware redirection-table entry for one I/O APIC pin. It carries the vector, delivery mode, destination mode, trigger mode, polarity, delivery status, remote IRR, mask bit, and destination field. `ioapic_write_entry()` at `arch/x86/kernel/apic/io_apic.c:316` writes one of these entries to the controller; `ioapic_mask_entry()` at `arch/x86/kernel/apic/io_apic.c:327` masks a pin. A pin is therefore the I/O APIC's equivalent of a hwirq, and the GSI-to-irq translation is performed by `mp_map_gsi_to_irq()` at `arch/x86/kernel/apic/io_apic.c:1031`.

The local APIC's vector allocation state lives in `struct apic_chip_data` in `arch/x86/kernel/apic/vector.c:26`. It contains `struct irq_cfg hw_irq_cfg`, the `vector` and `prev_vector`, the `cpu` and `prev_cpu`, the `irq`, and several one-bit flags including `move_in_progress`, `is_managed`, `can_reserve`, and `has_reserved`. `struct irq_cfg` at `arch/x86/include/asm/hw_irq.h:88` holds the destination mask and the vector. The per-CPU array `vector_irq`, indexed by vector, is the lookup table read by `call_irq_handler()` in the interrupt entry path; it is declared in `arch/x86/kernel/irq.c` and maintained by the vector code.

### 10.2.7 IDT gates and the vector space

Chapter 2 described `struct gate_struct` at `arch/x86/include/asm/desc_defs.h:134` and its `gate_desc` typedef. This chapter adds how the vector space is partitioned. `arch/x86/kernel/idt.c` installs exception gates from `def_idts` and `early_idts`, then `idt_setup_apic_and_irq_gates()` at `arch/x86/kernel/idt.c:294` fills the external-vector range from `irq_entries_start` and the system-vector range from `spurious_entries_start`. The `system_vectors` bitmap records which system vectors have been claimed, so that an unclaimed vector gets a spurious handler rather than a stale entry. The final `load_idt(&idt_descr)` and `set_memory_ro()` calls publish the table and make it read-only.

`FIRST_EXTERNAL_VECTOR` and `FIRST_SYSTEM_VECTOR` are the boundaries between device vectors reserved for the APIC and the high vectors used for IPIs, the local APIC timer, thermal events, and posted-interrupt notifications. Each of these has a named IDT entry point generated by `DEFINE_IDTENTRY_SYSVEC`, such as `sysvec_apic_timer_interrupt` at `arch/x86/kernel/apic/apic.c:1062` and `sysvec_kvm_posted_intr_wakeup_ipi` at `arch/x86/kernel/irq.c:345`. They bypass `vector_irq` entirely because their destination is fixed by the vector rather than by a device registration.

### 10.2.8 `struct softirq_action` and the softirq vector table

`struct softirq_action` at `include/linux/interrupt.h:594` contains a single field, `void (*action)(void)`. The global `softirq_vec` array is indexed by the enum at `include/linux/interrupt.h:552`: `HI_SOFTIRQ`, `TIMER_SOFTIRQ`, `NET_TX_SOFTIRQ`, `NET_RX_SOFTIRQ`, `BLOCK_SOFTIRQ`, `IRQ_POLL_SOFTIRQ`, `TASKLET_SOFTIRQ`, `SCHED_SOFTIRQ`, `HRTIMER_SOFTIRQ`, and `RCU_SOFTIRQ`. `open_softirq()` at `kernel/softirq.c:863` installs a handler into one slot; `raise_softirq()` at `kernel/softirq.c:847` sets the corresponding bit in the per-CPU pending word. The pending word is reached through `local_softirq_pending()` at `include/linux/interrupt.h:530`. On x86-64 its `local_softirq_pending_ref` macro at `arch/x86/include/asm/hardirq.h:91` selects the `__softirq_pending` per-CPU variable defined at `arch/x86/kernel/irq.c:37`.

The array is deliberately tiny and fixed at build time. Adding a softirq requires changing the enum and recompiling the kernel; there is no registration interface for modules. This is a design choice, not an oversight: softirqs are a scarce, high-priority resource, and allowing arbitrary modules to add them would make latency unpredictable. Workqueues are the extensible mechanism for general deferred work.

### 10.2.9 `struct tasklet_struct`

Tasklets are a live mechanism in Linux 7.4, defined at `include/linux/interrupt.h:695` and implemented in `kernel/softirq.c`. `struct tasklet_struct` contains `next` for chaining, `state` for scheduling bits, `atomic_t count` for disable nesting, `bool use_callback`, a union of the legacy `func` taking an `unsigned long` and the newer `callback` taking the tasklet pointer, and `data`. `tasklet_setup()` at `kernel/softirq.c:1032` installs the callback form; `tasklet_init()` at `kernel/softirq.c:1044` installs the legacy function form. `tasklet_schedule()` at `include/linux/interrupt.h:762` is an inline wrapper around `__tasklet_schedule()` at `kernel/softirq.c:895`, which appends the tasklet to the per-CPU `tasklet_vec` list and raises `TASKLET_SOFTIRQ`. `tasklet_hi_schedule()` uses `tasklet_hi_vec` and `HI_SOFTIRQ`.

The guarantee that makes tasklets useful is serialization: the same tasklet never runs on two CPUs at once, because `tasklet_trylock()` succeeds on only one CPU and a tasklet that fails the trylock is put back on the list. This differs from a workqueue, where the same work item is also prevented from running twice concurrently but through the `WORK_STRUCT_PENDING` bit in the work item rather than a tasklet state bit. Tasklets remain in active use in networking, block, and other low-level code; they are not a deprecated interface.

> **Then and now:** Readers of 2.6-era material will remember tasklets as the primary way to defer work from interrupt handlers, with workqueues presented as the newer alternative for work that could sleep. In Linux 7.4 both mechanisms are current and coexist. Tasklets still run from `TASKLET_SOFTIRQ` and `HI_SOFTIRQ` through `tasklet_action()` at `kernel/softirq.c:1020` and `tasklet_hi_action()` at line 1026, while `tasklet_setup()` at line 1032 is the preferred initialization interface. What has changed around them is the surrounding machinery: `struct irqaction` now carries a full `thread_fn` and a `struct task_struct *thread`, and `workqueue_softirq_action()` at `kernel/workqueue.c:3944` lets workqueues be serviced from the same softirq action that runs tasklets. The tasklet contract of non-sleeping, per-CPU-serialized execution is unchanged.

### 10.2.10 Workqueue structures

Workqueues span two headers and one large implementation file. `struct work_struct` at `include/linux/workqueue_types.h:16` is the public work item: an `atomic_long_t data` word that encodes both the pending bit and a pointer to the owning `struct pool_workqueue`, a `struct list_head entry`, a `work_func_t func`, and an optional lockdep map. The encoding of state in `data` is what lets `queue_work()` refuse a duplicate queue without taking a global lock. `struct delayed_work` at `include/linux/workqueue.h:114` embeds a work item and a `struct timer_list`, and `struct rcu_work` at `include/linux/workqueue.h:123` embeds a work item and a `struct rcu_head`.

The implementation adds three layers. `struct worker_pool` at `kernel/workqueue.c:199` owns a `worklist`, a `busy_hash` table of busy workers, a `manager`, `last_progress_ts` and `cpu_stall` for the stall watchdog, and a `struct workqueue_attrs *attrs` describing concurrency and NUMA affinity. `struct pool_workqueue` at `kernel/workqueue.c:258` is the bridge between a workqueue and a pool; it holds `nr_active`, `nr_in_flight`, `max_active`-related state, `flush_color`, and the `inactive_works` list. `struct workqueue_struct` at `kernel/workqueue.c:373` is the externally visible queue, holding the list of its pwqs, flush state, rescuer pointer, and `max_active` and `min_active`. `struct worker` is defined in `kernel/workqueue_internal.h:24` and holds the `task_struct`, the current work item, and the node used to link it into a pool.

The per-CPU worker pools are declared at `kernel/workqueue.c:527` and `kernel/workqueue.c:530`: `bh_worker_pools` for bottom-half work and `cpu_worker_pools` for normal CPU-bound work. That split is the structural reason a workqueue callback can be routed through a softirq action; the `bh_worker_pools` are serviced by `workqueue_softirq_action()`.

### 10.2.11 `struct nmiaction`

NMI handlers are registered through `struct nmiaction` at `arch/x86/include/asm/nmi.h:51`. It contains a `list_head`, a `nmi_handler_t handler`, a `max_duration`, flags, and a name. The NMI types are `NMI_LOCAL`, `NMI_UNKNOWN`, `NMI_SERR`, and `NMI_IO_CHECK`, and handlers return `NMI_DONE` or `NMI_HANDLED`. `__register_nmi_handler()` at `arch/x86/kernel/nmi.c:186` adds an action to the list for a type; `unregister_nmi_handler()` at `arch/x86/kernel/nmi.c:217` removes it. `set_emergency_nmi_handler()` at `arch/x86/kernel/nmi.c:248` installs a privileged handler that runs before the ordinary list. The NMI path is deliberately separate from the irq domain path because an NMI cannot be masked, routed by an I/O APIC, or deferred to a thread.

### 10.2.12 Flags and state macros

Several families of flags appear throughout the interrupt path, and keeping them separate is necessary to understand the code.

`IRQF_*` flags are the caller's request, stored in `struct irqaction.flags`. `IRQF_SHARED`, `IRQF_PERCPU`, `IRQF_NOBALANCING`, `IRQF_ONESHOT`, `IRQF_NO_AUTOEN`, `IRQF_NO_DEBUG`, and `IRQF_COND_ONESHOT` are defined at `include/linux/interrupt.h:74` through `include/linux/interrupt.h:88`. The trigger bits `IRQF_TRIGGER_RISING`, `IRQF_TRIGGER_FALLING`, `IRQF_TRIGGER_HIGH`, and `IRQF_TRIGGER_LOW` occupy the low bits of the same word. A request that omits the trigger bits inherits the line's configured trigger type from `irqd_get_trigger_type()` inside `__setup_irq()`.

`IRQD_*` flags are the core's state, stored in `irq_common_data.state_use_accessors` and accessed through helpers rather than directly. `IRQD_IRQ_DISABLED`, `IRQD_IRQ_MASKED`, `IRQD_IRQ_INPROGRESS`, `IRQD_AFFINITY_SET`, `IRQD_NO_BALANCING`, `IRQD_PER_CPU`, and `IRQD_WAKEUP_ARMED` are the ones that most often appear in the flow handlers. `IRQD_HANDLE_ENFORCE_IRQCTX` is the flag checked by `handle_irq_desc()` before it calls a flow handler from a non-interrupt context.

`IRQS_*` flags are internal descriptor state stored in `core_internal_state__do_not_mess_with_it` and `istate`. `IRQS_PENDING` records that an interrupt arrived while the line was masked and must be resent; `IRQS_ONESHOT` records that the line stays masked until a threaded handler finishes; `IRQS_AUTODETECT` and `IRQS_WAITING` belong to the spurious-interrupt detection described in section 10.3.15; `IRQS_SPURIOUS_DISABLED` marks a line that was disabled after too many unhandled interrupts.

`IRQTF_*` flags live in `struct irqaction.thread_flags` and control the threaded handler. `IRQTF_RUNTHREAD` is set by `__irq_wake_thread()` and cleared by `irq_wait_for_interrupt()`; `IRQTF_AFFINITY` asks the thread to move itself to the irq's effective affinity mask; `IRQTF_FORCED_THREAD` marks a split handler created by `irq_setup_forced_threading()`.

The four families are deliberately distinct because they answer different questions: what the driver asked for, what the irq core believes, what the descriptor is currently doing, and what the thread should do next. Code that confuses them is usually wrong in a way that only appears under load or during CPU hotplug.

## 10.3 Control flow through named functions

### 10.3.1 Building the IDT for interrupt delivery

IDT construction is a boot-time sequence. `idt_setup_early_handler()` at `arch/x86/kernel/idt.c:330` installs a minimal table so the kernel can take faults while setting itself up. `idt_setup_traps()` at `arch/x86/kernel/idt.c:232` replaces the exception entries with their real handlers, using IST slots for NMI, double fault, debug, and machine check so that a corrupted kernel stack does not prevent the report. `idt_setup_apic_and_irq_gates()` at `arch/x86/kernel/idt.c:294` is the step that matters for this chapter: it installs the APIC-specific system vectors, then iterates over the clear bits from `FIRST_EXTERNAL_VECTOR` upward and installs `irq_entries_start + IDT_ALIGN * (i - FIRST_EXTERNAL_VECTOR)` as the handler for every external vector. That array of entry stubs is generated in assembly, and each stub knows its own vector so that it can call `common_interrupt` with the vector encoded in the frame.

The final three operations in that function are easy to overlook. `idt_map_in_cea()` maps the table into the CPU entry area so that it can be found through a fixed per-CPU address; `load_idt(&idt_descr)` publishes the table; and `set_memory_ro()` makes it read-only. Once this is done, the vectors are live and the local APIC can begin delivering device interrupts. If FRED is later enabled, `idt_invalidate()` at `arch/x86/kernel/idt.c:346` installs an invalid IDT so that any accidental IDT use becomes an immediate fault rather than a silent misdelivery.

### 10.3.2 Local APIC initialization and x2APIC

`apic_intr_mode_init()` at `arch/x86/kernel/apic/apic.c:1365` is the entry point for selecting the interrupt controller mode. It calls the internal `__apic_intr_mode_select()` at `arch/x86/kernel/apic/apic.c:1252`, which decides between PIC, APIC, and x2APIC modes based on hardware capabilities and boot parameters, and then `apic_bsp_setup()` at `arch/x86/kernel/apic/apic.c:2342` performs the boot-processor setup. The decision is recorded in `x2apic_mode`, exported at `arch/x86/kernel/apic/apic.c:1684`.

`setup_local_APIC()` at `arch/x86/kernel/apic/apic.c:1509` programs the local APIC's register state: the task priority, the logical destination, the destination format, the spurious interrupt vector, and the local vector table entries. `end_local_APIC_setup()` at `arch/x86/kernel/apic/apic.c:1650` applies the final Enable bit. Each secondary CPU goes through `x2apic_setup()` at `arch/x86/kernel/apic/apic.c:1771`, which enables x2APIC mode if the boot processor selected it and warns if the hardware lock state disagrees.

x2APIC matters because it changes how the APIC registers are accessed. In xAPIC mode the registers are memory-mapped through a page that must be mapped into the kernel address space; in x2APIC mode they are accessed through MSRs, which removes the mapping and allows 32-bit APIC IDs. `enable_IR_x2apic()` at `arch/x86/kernel/apic/apic.c:1906` is the path that enables interrupt remapping together with x2APIC. On the reference build, `CONFIG_X86_X2APIC` is enabled by a Kconfig default because `CONFIG_HYPERVISOR_GUEST=y` satisfies its dependency, so the code is present and the mode is selected when the hardware supports it. The `nox2apic` boot parameter, parsed by `setup_nox2apic()` at `arch/x86/kernel/apic/apic.c:1746`, forces a fallback.

### 10.3.3 I/O APIC initialization and pin mapping

`enable_IO_APIC()` at `arch/x86/kernel/apic/io_apic.c:1272` discovers the controllers described by ACPI or MP tables, and `setup_IO_APIC()` at `arch/x86/kernel/apic/io_apic.c:2270` creates an irq domain for each controller through `mp_irqdomain_create()` at `arch/x86/kernel/apic/io_apic.c:2209`. `setup_IO_APIC_irqs()` at `arch/x86/kernel/apic/io_apic.c:1126` then programs the redirection table entries for the interrupts that the kernel intends to use.

The mapping from a device's global system interrupt to a Linux irq goes through `mp_map_pin_to_irq()` at `arch/x86/kernel/apic/io_apic.c:953` and `mp_map_gsi_to_irq()` at `arch/x86/kernel/apic/io_apic.c:1031`. These functions consult ACPI interrupt source overrides, which is how a device asserted as level-triggered active-low in firmware gets the right trigger and polarity in the `struct IO_APIC_route_entry`. Once the irq is allocated, `ioapic_set_affinity()` at `arch/x86/kernel/apic/io_apic.c:1795` reprograms the destination field when the irq affinity mask changes.

The distinction between an I/O APIC pin and a local APIC vector is visible here. The pin is the input side, described by a GSI and a redirection entry. The vector is the output side, allocated by the local APIC and placed into the redirection entry. `struct irq_data` for the I/O APIC irq and its parent `struct irq_data` for the vector domain are chained through `parent_data`, which is exactly the hierarchical domain feature described in section 10.2.4.

### 10.3.4 Vector allocation

`assign_irq_vector()` at `arch/x86/kernel/apic/vector.c:275` is the function that chooses a vector and a target CPU for an irq. It works from `vector_matrix`, a per-CPU allocation bitmap, and it holds `vector_lock` while searching so that the online CPU set cannot change underneath it. `lock_vector_lock()` and `unlock_vector_lock()` at the top of the file are the wrappers used by the entry path when it must re-read the vector-to-descriptor mapping safely.

The allocation result is stored in `struct apic_chip_data` and published in the per-CPU `vector_irq` array. When affinity moves, `move_in_progress` is set and the old vector is retained in `prev_vector`, because an interrupt already in the local APIC's IRR may still arrive on the old CPU after the software affinity has changed. This is the reason `call_irq_handler()` has its reevaluation path: it takes `vector_lock` and re-reads `vector_irq` when the fast path sees a shutdown marker.

### 10.3.5 Delivery from vector to driver handler

The assembly entry stub for an external vector calls `common_interrupt()` at `arch/x86/kernel/irq.c:273`. That function calls `set_irq_regs(regs)` to publish the register frame, checks with `RCU_LOCKDEP_WARN()` that RCU is watching, and calls `call_irq_handler()` with the vector from the frame. `call_irq_handler()` at `arch/x86/kernel/irq.c:228` reads `vector_irq[vector]` with `likely()` because the normal case is a valid descriptor. If the entry is `VECTOR_UNUSED` or `VECTOR_SHUTDOWN`, it falls back to the locked `reevaluate_vector()` path described above; if no descriptor can be found, it returns false and `common_interrupt()` calls `apic_eoi()` to avoid leaving a stuck interrupt slot.

With a descriptor in hand, `handle_irq()` at `arch/x86/kernel/irq.c:205` takes the x86-64 branch and calls `generic_handle_irq_desc(desc)`, which is the inline call to `desc->handle_irq(desc)`. `handle_irq_desc()` at `kernel/irq/irqdesc.c:676` is the generic wrapper used when the caller has an irq number rather than a descriptor; it performs the `in_hardirq()` enforcement check and then reaches the same inline.

The flow handler is chosen when the irq is set up. `handle_level_irq()` at `kernel/irq/chip.c:685` masks the line early because a level interrupt stays asserted until the device state is cleared. `handle_edge_irq()` at `kernel/irq/chip.c:823` marks pending state and allows nesting. `handle_fasteoi_irq()` at `kernel/irq/chip.c:736`, the common choice for MSI and I/O APIC interrupts, calls `handle_irq_event()` and then `cond_unmask_eoi_irq()` so that EOI happens once, after the handler. `handle_percpu_irq()` at `kernel/irq/chip.c:867` is the minimal path for interrupts that are local to one CPU and need no affinity management.

There are three entry points into this dispatch layer and they are not interchangeable. `generic_handle_irq_desc()` is the inline used by architecture entry code that already has a descriptor; it does no checks at all. `generic_handle_irq()` at `kernel/irq/irqdesc.c:700` takes a Linux irq number, resolves it with `irq_to_desc()`, and calls `handle_irq_desc()`. `handle_irq_desc()` adds the `IRQD_HANDLE_ENFORCE_IRQCTX` check so that a chip marked as requiring real interrupt context cannot be invoked from a task context through `generic_handle_irq_safe()`. A driver that calls the wrong one normally gets the same result, but the distinction matters for chips that enforce context and for irq numbers that are not present in the sparse radix tree.

All of these converge on `handle_irq_event()` at `kernel/irq/handle.c:255`. It clears `IRQS_PENDING`, sets `IRQD_IRQ_INPROGRESS`, drops `desc->lock` around the call, and invokes `handle_irq_event_percpu()`. The inner loop in `__handle_irq_event_percpu()` at `kernel/irq/handle.c:185` walks `desc->action` and calls `action->handler(irq, action->dev_id)` for each action. It re-checks that interrupts are disabled after each call, so a driver that accidentally enables them is caught immediately. A return of `IRQ_WAKE_THREAD` calls `__irq_wake_thread()` at `kernel/irq/handle.c:61`, which is the handoff to the threaded path described next.

### 10.3.6 Registration: from `request_irq()` to an installed action

`request_irq()` at `include/linux/interrupt.h:175` is a static inline wrapper. It calls `request_threaded_irq(irq, handler, NULL, flags | IRQF_COND_ONESHOT, name, dev)`; in other words, an ordinary request is just a threaded request with no thread function. `request_any_context_irq()` at `kernel/irq/manage.c:2244` is the variant that chooses between a hardirq and a threaded handler based on whether the context can sleep. `request_nmi()` at `kernel/irq/manage.c:2293` is the NMI-specific variant.

`request_threaded_irq()` at `kernel/irq/manage.c:2137` allocates a `struct irqaction`, fills in the handler and thread function, and calls `__setup_irq()`. That function at `kernel/irq/manage.c:1436` is the real registration logic. It takes `desc->request_mutex`, validates the trigger type against the chip's default, checks shared-line compatibility, calls `setup_irq_thread()` at `kernel/irq/manage.c:1410` if a thread was requested, applies `IRQF_ONESHOT` and `IRQF_NOBALANCING` state, and calls `irq_startup()` unless `IRQF_NO_AUTOEN` was set. It then links `new` into the action list, resets the spurious-interrupt counters, registers the procfs entries, and waits for the new thread to become ready.

The sharing check is what makes `dev_id` mandatory for `IRQF_SHARED`. `__setup_irq()` walks the existing actions and refuses a new one whose flags conflict with an existing action. The most common conflict is trigger polarity: two devices sharing a line must agree that the line is level-triggered active-low, because there is only one physical configuration for the pin.

Teardown is symmetric. `free_irq()` at `kernel/irq/manage.c:2020` calls `__free_irq()` at `kernel/irq/manage.c:1873`, which removes the action from the list, stops its thread with `kthread_stop()`, drains any in-flight handling, and calls `irq_shutdown()` when the last action is gone. `synchronize_irq()` at `kernel/irq/manage.c:133` waits until no handler or threaded handler for the irq is still running, which is the primitive a driver uses before releasing a device whose interrupt could still be in flight.

### 10.3.7 Threaded interrupt handlers

A threaded handler is an ordinary kernel thread created by `setup_irq_thread()` and run by `irq_thread()` at `kernel/irq/manage.c:1251`. The thread starts with `irq_thread_set_ready()`, calls `sched_set_fifo(current)` to get real-time scheduling, and then loops in `irq_wait_for_interrupt()` at `kernel/irq/manage.c:1056`, sleeping with `TASK_INTERRUPTIBLE` until `IRQTF_RUNTHREAD` is set. When it wakes, it calls either `irq_thread_fn()` at `kernel/irq/manage.c:1143` or `irq_forced_thread_fn()` at `kernel/irq/manage.c:1160`, depending on whether forced threading is active. A return of `IRQ_WAKE_THREAD` from the threaded handler wakes a secondary action, which supports the two-stage case where a forced primary handler hands off to a real thread.

`irq_finalize_oneshot()` at `kernel/irq/manage.c:1088` is the counterpart to the hardirq-side masking. If the line is marked `IRQS_ONESHOT`, the line stays masked after the hardirq handler returns, and the thread must unmask it after its handler completes, provided the irq has not been disabled in the meantime. This is why an `IRQF_ONESHOT` threaded handler can safely sleep while handling a level-triggered interrupt: the line cannot reassert until the handler is finished.

Forced threading is controlled by `CONFIG_IRQ_FORCED_THREADING`, whose Kconfig definition is at `kernel/irq/Kconfig:106` and which is selected by the x86 Kconfig at `arch/x86/Kconfig:309`, so it is enabled in the reference build. The `threadirqs` boot parameter is parsed by `setup_forced_irqthreads()` at `kernel/irq/manage.c:31`. Without the parameter, the static key is false and normal handlers run in hardirq context. With it, `irq_setup_forced_threading()` at `kernel/irq/manage.c:1320` splits each handler into a primary stub that simply returns `IRQ_WAKE_THREAD` and a secondary action with the real handler, moving nearly all interrupt work into process context. The option is a latency and debugging tool rather than the default mode.

### 10.3.8 Hardirq exit and softirq invocation

`irq_enter()` at `kernel/softirq.c:730` increments the hardirq preempt-count offset and performs RCU and idle accounting. `irq_exit()` at `kernel/softirq.c:819` is its counterpart. Both funnel through `__irq_exit_rcu()` at `kernel/softirq.c:767`, which disables local interrupts, subtracts `HARDIRQ_OFFSET`, and then calls `invoke_softirq()` only if `in_interrupt()` is now false and `local_softirq_pending()` is nonzero. The `in_interrupt()` check is what prevents softirqs from running while still nested inside another interrupt.

`invoke_softirq()` is an inline that chooses between calling `do_softirq_own_stack()` and waking `ksoftirqd` depending on the configuration and nesting depth. `do_softirq()` at `kernel/softirq.c:556` is the user-callable entry point for process context; it returns immediately if `in_interrupt()` is true, saves flags, and calls the stack-switching path when pending bits exist. `asmlinkage __visible void __softirq_entry __do_softirq(void)` at `kernel/softirq.c:701` is the definition (declared as `asmlinkage void __do_softirq(void)` at `include/linux/interrupt.h:600`); it is a thin wrapper around `handle_softirqs(false)`.

`handle_softirqs()` at `kernel/softirq.c:625` is the actual loop. It snapshots `local_softirq_pending()`, clears the pending word, enables local interrupts, and walks the set bits with `ffs()`. For each bit it calls the corresponding `softirq_vec[nr].action()` after incrementing statistics and tracing entry and exit. It also verifies that the handler did not change `preempt_count()`, repairing it with `preempt_count_set()` if a buggy handler did. When the loop finishes, it disables interrupts and re-reads the pending word. If new bits were raised and the time and restart budgets allow, it jumps back to `restart`; otherwise it calls `wakeup_softirqd()` and returns.

The budgets are explicit: `MAX_SOFTIRQ_TIME` is two milliseconds expressed in jiffies and `MAX_SOFTIRQ_RESTART` is ten, both defined at `kernel/softirq.c:589-590`. They prevent a stream of newly raised softirqs from locking up the CPU. `run_ksoftirqd()` at `kernel/softirq.c:1125` is the per-CPU thread that picks up the work when the inline budget is exhausted; it calls `handle_softirqs(true)` on its own stack. `raise_softirq_irqoff()` at `kernel/softirq.c:830` is the primitive used when interrupts are already disabled, and `raise_softirq()` adds the flag save and restore around it.

Under `CONFIG_IRQ_FORCED_THREADING`, the same file also manages `ktimerd`, a per-CPU thread for timer softirq work when forced threading is active. That is a delivery mechanism for timer expiry, not a timer implementation; the timer wheel and hrtimer logic belong to [Chapter 11, Time and timers](11-time-and-timers.md).

### 10.3.9 Tasklet execution

`tasklet_action()` at `kernel/softirq.c:1020` and `tasklet_hi_action()` at `kernel/softirq.c:1026` are registered as the actions for `TASKLET_SOFTIRQ` and `HI_SOFTIRQ` by `softirq_init()` at `kernel/softirq.c:1105`. Both call `workqueue_softirq_action()` first and then `tasklet_action_common()` at `kernel/softirq.c:973` with the appropriate per-CPU list.

`tasklet_action_common()` disables interrupts long enough to detach the whole list, re-enables them, and then processes each tasklet with `tasklet_trylock()`. A tasklet whose `count` is nonzero is skipped and requeued, which is how `tasklet_disable()` defers execution. A tasklet whose trylock fails because another CPU owns it is also requeued and its softirq bit is raised again. The requeue path re-raises the softirq rather than spinning, so a heavily contended tasklet does not burn CPU in the softirq loop. `tasklet_kill()` at `kernel/softirq.c:1079` waits for a tasklet to stop running and is the standard teardown operation before freeing the memory it uses.

### 10.3.10 Workqueue execution

`queue_work()` at `include/linux/workqueue.h:697` is an inline wrapper that calls `queue_work_on(WORK_CPU_UNBOUND, wq, work)`. `queue_work_on()` at `include/linux/workqueue.h:623` is declared in the header and implemented at `kernel/workqueue.c:2605`. It selects a CPU and calls `__queue_work()` at `kernel/workqueue.c:2421`. That function tests and sets the pending bit in `work_struct.data`, resolves the target `struct pool_workqueue`, and calls `insert_work()` at `kernel/workqueue.c:2366` to append the item to `worker_pool->worklist`. If no worker is running, it wakes or creates one. The pending bit in `data` is the reason a second `queue_work()` on the same item returns false without doing anything.

`worker_thread()` at `kernel/workqueue.c:3621` is the per-worker loop. It sleeps when the worklist is empty, wakes when work is inserted, and calls `process_one_work()` at `kernel/workqueue.c:3400` for each item. `process_one_work()` sets the current work pointer, applies the worker's attributes, invokes `work->func(work)`, and then clears the pending bit and handles flush bookkeeping. Because it runs in a normal kernel thread, a callback may sleep, allocate with `GFP_KERNEL`, and take mutexes. `flush_work()` at `kernel/workqueue.c:4671` waits until a previously queued item has completed, and `destroy_workqueue()` at `kernel/workqueue.c:6399` drains a queue before tearing it down.

Cancellation and flushing are part of the same contract. `flush_work()` at `kernel/workqueue.c:4671` waits until the specified item has finished executing, including the case where it was already running when the call began; it returns false if the item was never queued. `cancel_work_sync()` and `cancel_delayed_work_sync()` remove a pending item and wait for a running one, which is the pattern a driver uses before freeing the memory that the callback would touch. `destroy_workqueue()` calls `drain_workqueue()` first so that every queued item can complete before the pools are torn down. Each of these operations runs in process context and may sleep, which is why workqueues are the only deferral mechanism here with a synchronous completion API.

**Since 7.4:** The bottom-half path is different. `workqueue_softirq_action()` at `kernel/workqueue.c:3944` looks up the calling CPU's `bh_worker_pools` entry and calls `bh_worker()` at `kernel/workqueue.c:3873` if `need_more_worker()` says a worker is required. The worker's restart and time budgets are `BH_WORKER_RESTARTS` (10 restarts) and `BH_WORKER_JIFFIES` (2 ms), defined at `kernel/workqueue.c:148-149`. When either budget is exhausted, `bh_worker()` yields the softirq and emits `trace_workqueue_bh_budget_yield()`, so a long BH workqueue stream cannot monopolize the softirq. This is invoked from the tasklet actions, so a work item queued to a BH workqueue can be executed without waiting for a separate kworker wakeup. The comment above `workqueue_softirq_action()` describes a planned conversion of remaining tasklet users to workqueues, after which the bridge would be simplified; in 7.4 it is current code and part of the normal softirq path.

### 10.3.11 MSI and MSI-X setup

A PCI device begins with INTx emulation and switches to MSI or MSI-X only after the driver or core enables it. `__pci_enable_msi_range()` at `drivers/pci/msi/msi.c:424` allocates one or more contiguous MSI vectors; `__pci_enable_msix_range()` at `drivers/pci/msi/msi.c:803` allocates an arbitrary set of MSI-X vectors from a table. Both paths create one `struct msi_desc` per vector through `msi_capability_init()` at `drivers/pci/msi/msi.c:404` or `msix_capability_init()` at `drivers/pci/msi/msi.c:724`, and each descriptor obtains a Linux irq from an MSI irq domain.

The actual message is composed and written by `pci_write_msi_msg()` at `drivers/pci/msi/msi.c:268`, which calls `__pci_write_msi_msg()` at `drivers/pci/msi/msi.c:250`. The address and data in `struct msi_msg` encode the target local APIC and vector; with interrupt remapping enabled, the message instead carries a handle that the I/O MMU translates. Masking is done through `pci_msi_mask_irq()` at `drivers/pci/msi/msi.c:146`, which manipulates the PCI MSI mask bits rather than an I/O APIC redirection entry.

Because an MSI is a memory write, it needs no shared pin and no I/O APIC route entry. Delivery goes straight to the local APIC vector, and `call_irq_handler()` finds the descriptor through `vector_irq` exactly as it does for an INTx interrupt. This is why the flow handler for MSI is usually `handle_fasteoi_irq()`: the edge-like message has no level state to clear, but the local APIC still needs an EOI.

### 10.3.12 NMI delivery

An NMI arrives through the dedicated NMI vector and is delivered by `exc_nmi()` at `arch/x86/kernel/nmi.c:544`, installed as an `ISTG` entry in `def_idts` with `IST_INDEX_NMI`. That gives it a separate stack so that a kernel-stack overflow does not prevent handling. The handler calls `nmi_handle()` at `arch/x86/kernel/nmi.c:139`, which walks the lists of `struct nmiaction` for `NMI_LOCAL`, `NMI_UNKNOWN`, `NMI_SERR`, and `NMI_IO_CHECK`, calls the emergency handler first if one is installed, and stops when a handler returns `NMI_HANDLED`. If nobody handles it, `unknown_nmi_error()` at `arch/x86/kernel/nmi.c:334` reports the event and may panic depending on `unknown_nmi_panic` and `panic_on_unrecovered_nmi`.

The irq-subsystem NMI path is separate. `request_nmi()` at `kernel/irq/manage.c:2293` registers an action on an irq line whose chip supports NMI delivery, indicated by `IRQCHIP_SUPPORTS_NMI`; `irq_nmi_setup()` at `kernel/irq/manage.c:1392` calls the chip's `irq_nmi_setup` method. `handle_fasteoi_nmi()` at `kernel/irq/chip.c:792` is the restricted flow handler for such lines: it issues only an EOI and never masks or unmasks the line. `free_nmi()` at `kernel/irq/manage.c:2080` reverses the setup. This path lets a device raise an NMI through a specially configured interrupt line, while still using the generic irq descriptor and action machinery.

NMIs cannot be deferred to a workqueue or a threaded handler because they may arrive while the kernel is in the middle of a critical section that assumes no reentry. The handler list is therefore the whole mechanism, and `nmi_check_duration()` at `arch/x86/kernel/nmi.c:114` warns about handlers that take too long.

### 10.3.13 FRED delivery

Flexible Return and Event Delivery replaces the IDT-based event delivery with a single entry point and hardware-managed stack levels. Chapter 2 described the MSR programming in `cpu_init_fred_exceptions()` at `arch/x86/kernel/fred.c:28`, which sets `X86_CR4_FRED` and calls `idt_invalidate()`. The delivery-side consequence is that the `common_interrupt` path described in section 10.3.5 is not used when FRED is active. Events arrive at `asm_fred_entrypoint_user`, and the FRED stack frame is visible in `struct pt_regs` starting at `orig_ax`.

`arch/x86/kernel/fred.c` defines the stack-level policy: `FRED_DB_STACK_LEVEL` is 1, `FRED_NMI_STACK_LEVEL` and `FRED_MC_STACK_LEVEL` are 2, and `FRED_DF_STACK_LEVEL` is 3 because a double fault under FRED means the selected stack was unusable. `cpu_init_fred_rsps()` at `arch/x86/kernel/fred.c:73` derives the corresponding stack pointers from the per-CPU interrupt stack area. The NMI entry used under FRED is `DEFINE_FREDENTRY_NMI(exc_nmi)` at `arch/x86/kernel/nmi.c:715`. It calls `default_do_nmi()` at `arch/x86/kernel/nmi.c:364`, from which the same `nmi_handle()` logic at `arch/x86/kernel/nmi.c:139` is reached through a different entry stub.

`CONFIG_X86_FRED` is defined at `arch/x86/Kconfig:552` with no default and is absent from `arch/x86/configs/x86_64_defconfig`. It is therefore **not enabled in the reference build**; the IDT path is the one that runs. A virtualization configuration can select it through `KVM_INTEL` at `arch/x86/kvm/Kconfig:105`, whose `select X86_FRED if X86_64` is at line 108, but that option is also absent from the reference defconfig. Readers should treat the FRED code as a supported alternative that this book describes for completeness, not as the active path in the configuration validated here.

### 10.3.14 Disabling, enabling, and affinity changes

A driver can inhibit an irq line with `disable_irq()` at `kernel/irq/manage.c:723` or `disable_irq_nosync()` at `kernel/irq/manage.c:703`. Both funnel into `__disable_irq()` at `kernel/irq/manage.c:677`, which increments `desc->depth`. The line is actually masked only when the depth goes from zero to one, so nested calls from independent owners are safe. `disable_irq()` additionally calls `synchronize_irq()` so that it returns only after any handler already in flight has finished; `disable_irq_nosync()` skips that wait and is therefore usable from contexts where waiting is not permitted. `enable_irq()` at `kernel/irq/manage.c:813` decrements the same depth and calls `__enable_irq()` at `kernel/irq/manage.c:771` when it reaches zero. An underflow is reported as an error rather than silently re-enabling the line, because it almost always means a driver has mismatched its disable and enable calls.

Affinity changes go through `irq_set_affinity()` at `kernel/irq/manage.c:483`, which calls `__irq_set_affinity()` and eventually `irq_set_affinity_locked()` at `kernel/irq/manage.c:378`. That function checks whether the chip can set affinity, intersects the requested mask with the online CPUs, and calls `irq_do_set_affinity()` at `kernel/irq/manage.c:234`. The result is written to `irq_common_data.effective_affinity`, and a notifier registered with `irq_set_affinity_notifier()` at `kernel/irq/manage.c:555` is queued to a workqueue so that userspace can learn about the change without running in interrupt context. `irq_force_affinity()` at `kernel/irq/manage.c:500` bypasses some of the validation for cases where the caller knows the target CPU is already offline and the change is corrective.

Wakeup configuration is separate from enablement. `irq_set_irq_wake()` at `kernel/irq/manage.c:870` increments `wake_depth` and calls the chip's `irq_set_wake` method so that the interrupt can wake the system from a suspended state. The wrapper maintains its own nesting count for the same reason as `depth`: multiple drivers may independently request that a line be wake-capable.

### 10.3.15 Spurious interrupt detection

`note_interrupt()` at `kernel/irq/spurious.c:222` is called by `handle_irq_event_percpu()` after every interrupt. It compares the handler's return value with what the irq settings expect and maintains `desc->irq_count` and `desc->irqs_unhandled`. When a line produces many interrupts that no action claims, the kernel concludes that the interrupt is spurious — typically a misconfigured shared line or a device that asserts without a matching status bit.

The response is gradual. First the kernel disables the irq with `irq_disable()` and marks it `IRQS_SPURIOUS_DISABLED`. A periodic timer in `kernel/irq/spurious.c` then polls the line through `poll_spurious_irqs()` at `kernel/irq/spurious.c:106`, using `try_one_irq()` at `kernel/irq/spurious.c:28` to see whether a real handler would claim it. If one does, the line is re-enabled; if not, it stays disabled and the event is reported through `report_bad_irq()` at `kernel/irq/spurious.c:179`. The `irqfixup` and `irqpoll` boot parameters, parsed at `kernel/irq/spurious.c:394` and `kernel/irq/spurious.c:408`, make the kernel more aggressive about trying to route an unclaimed interrupt to any registered handler. This is a recovery mechanism, not a normal path; its presence explains why `struct irq_desc` carries the aging counters described in section 10.2.1.

A related path is `check_irq_resend()` at `kernel/irq/resend.c:122`. If an interrupt is raised while the line is masked or while another CPU is still handling it, the flow handler sets `IRQS_PENDING`. Once the line is usable again, `check_irq_resend()` asks the chip to retrigger it through `irq_retrigger`, so the event is not lost. The two mechanisms complement each other: spurious detection handles interrupts nobody wants, while resend handles interrupts that arrived at the wrong moment.

### 10.3.16 CPU hotplug and vector migration

Because vectors are a per-CPU resource and affinity masks name CPUs, CPU hotplug must move interrupt state. `fixup_irqs()` at `arch/x86/kernel/irq.c:467` is the architecture entry point called when a CPU goes offline. It walks the irqs whose affinity included the dying CPU, retargets them through `irq_force_affinity()`, and waits for the migration to complete. The vector code's `prev_cpu` and `prev_vector` fields exist for exactly this window: an interrupt that was already posted to the old CPU may still be delivered there after the software affinity has moved.

Softirqs have a parallel hotplug mechanism. The `CPUHP_SOFTIRQ_DEAD` state is registered by `spawn_ksoftirqd()` at `kernel/softirq.c:1222`, and `takeover_tasklets()` at `kernel/softirq.c:1142` moves tasklets from the dying CPU's `tasklet_vec` and `tasklet_hi_vec` to the lists of a surviving CPU. The `SOFTIRQ_HOTPLUG_SAFE_MASK` at `include/linux/interrupt.h:581` identifies vectors whose handlers manage their own hotplug state; those are not moved by the generic takeover code. Together these paths explain why the hotplug callbacks in `kernel/softirq.c` touch tasklet list heads directly rather than going through `tasklet_schedule()`: the tasklets must be moved without running them on the CPU that is leaving.

Workqueues handle hotplug through their own CPU-active and CPU-dead notifiers, which rebuild unbound worker pools and may start rescue workers for pools that cannot otherwise make progress. The rescuer field in `struct workqueue_struct` and the `maydays` list exist for that case. The details are workqueue-internal rather than interrupt-internal, but the shape is the same as the irq and tasklet paths: detect the CPU transition, move the state, and guarantee that no work item is stranded on a CPU that no longer runs tasks.

## 10.4 Interactions with other subsystems

### 10.4.1 What this chapter consumes

The hardware exception model in [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md) supplies the descriptor layout, the fault/trap/interrupt distinction, `struct pt_regs`, the IST, and the FRED configuration. This chapter does not repeat those descriptions; it starts from the installed gates and follows the software path. The device-model side of interrupt allocation — how a `struct device` acquires an irq through firmware or PCI configuration — is owned by [Chapter 23, Device model and drivers](23-device-model-and-drivers.md).

### 10.4.2 What this chapter produces

The canonical names established here are used throughout the book. `request_irq()` and `struct irqaction` are the anchors for driver registration. `struct irq_desc` and `handle_fasteoi_irq()` are the anchors for the generic irq core. `irq_exit_rcu()`, `__do_softirq()`, and `raise_softirq()` are the anchors for deferred kernel work. `queue_work()` and `tasklet_schedule()` are the anchors for work that cannot run in hardirq context. When a later chapter says that a subsystem "raises a softirq" or "queues work," it means the mechanisms described in sections 10.3.8 through 10.3.10.

### 10.4.3 Boundaries that are easy to cross by mistake

Timer interrupt delivery is in scope here; timer expiry is not. When the local APIC timer vector is taken, `sysvec_apic_timer_interrupt` at `arch/x86/kernel/apic/apic.c:1062` is the entry point this chapter identifies. What happens inside the timer subsystem after that entry is owned by [Chapter 11, Time and timers](11-time-and-timers.md). The `ktimerd` thread mentioned in section 10.3.8 is a delivery vehicle, not a timer wheel.

Softirqs are used heavily by networking, block I/O, and RCU, but this chapter describes only the softirq engine. The `NET_RX_SOFTIRQ` handler belongs to the network stack, `BLOCK_SOFTIRQ` completion belongs to [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md), and the RCU softirq belongs to [Chapter 12, Synchronization](12-synchronization.md). The `SOFTIRQ_HOTPLUG_SAFE_MASK` at `include/linux/interrupt.h:581` records which vectors have CPU-hotplug support; the semantics of that support belong to the subsystems that set the bits.

Locking rules are not redefined here. The raw spinlock in `struct irq_desc`, the pending bit in `struct work_struct`, and the tasklet state bits are mechanisms whose correct use depends on the memory-model rules in [Chapter 12, Synchronization](12-synchronization.md). Likewise, tracing of irq entry, exit, handler duration, and softirq activity is owned by [Chapter 28, Tracing and observability](28-tracing-and-observability.md); the `trace_softirq_entry()` and `trace_irq_handler_entry()` calls cited above are invocation points, not tracing internals.

Virtualization adds another delivery layer. Posted interrupts and interrupt remapping are implemented through irq domains and the vector code described here, but the guest-side injection logic is owned by [Chapter 29, Virtualization](29-virtualization.md). The `sysvec_posted_msi_notification` entry at `arch/x86/kernel/irq.c:425` is a boundary marker between the two chapters.

### 10.4.4 A worked example: one packet arrival

It is useful to trace a single event end to end to see where each boundary lies. Consider a PCI network card configured for MSI-X. During probe, the driver in [Chapter 23, Device model and drivers](23-device-model-and-drivers.md) calls `pci_alloc_irq_vectors()` and then `request_irq()` for each receive queue. The generic layer calls `request_threaded_irq()`, which allocates a `struct irqaction` and calls `__setup_irq()` on the descriptor that the MSI domain created. The MSI core composes a `struct msi_msg` whose address and data encode the target CPU and a freshly allocated vector, and `pci_write_msi_msg()` writes that message into the device's MSI-X table.

A packet arrives. The device performs a memory write to the APIC address encoded in the message. The local APIC on the target CPU sets the bit in its interrupt request register, and the CPU takes the vector at the next instruction boundary. The IDT gate points at the generated `irq_entries_start` stub, which calls `common_interrupt()`. `call_irq_handler()` looks up `vector_irq[vector]` and obtains the descriptor. The flow handler, `handle_fasteoi_irq()`, acquires `desc->lock`, checks that the line can be handled, and calls `handle_irq_event()`. The driver's handler runs in hardirq context, acknowledges the device, and calls `napi_schedule()` — a network-layer operation owned outside this chapter — which raises `NET_RX_SOFTIRQ` through `raise_softirq_irqoff()`.

The handler returns `IRQ_HANDLED`. The flow handler calls `cond_unmask_eoi_irq()`, and the hardirq exit path calls `irq_exit_rcu()`. Because no other interrupt is nested and `local_softirq_pending()` is nonzero, `invoke_softirq()` calls `__do_softirq()`, which reaches `handle_softirqs()`. The network receive action drains packets in softirq context with interrupts enabled. If the receive budget is exhausted while more packets are pending, the network layer re-raises its softirq, and `handle_softirqs()` eventually calls `wakeup_softirqd()` rather than restarting again.

Notice where the chapter stops. The MSI-X table layout and the number of queues are device-model decisions. The NAPI budget and the socket enqueue are network decisions. The locking around the socket queue is a synchronization decision. What this chapter owns is the vector lookup, the descriptor dispatch, the flow handler, the context transition, and the softirq engine that gave the network layer a place to run.

## 10.5 Configuration labels

The reference build is `arch/x86/configs/x86_64_defconfig`. A symbol absent from that file may still be enabled by a `default y` statement or a `select` in Kconfig; the state below describes the resulting reference build.

| Symbol | Definition and default state | State in reference build | Where it matters here |
| --- | --- | --- | --- |
| `CONFIG_SMP` | `bool "Symmetric multi-processing support"` at `arch/x86/Kconfig:437` | `=y` explicit at `arch/x86/configs/x86_64_defconfig:31` | Adds affinity fields to the irq descriptor and common irq data |
| `CONFIG_HYPERVISOR_GUEST` | `bool` in `arch/x86/Kconfig` | `=y` explicit at `arch/x86/configs/x86_64_defconfig:32` | Satisfies the x2APIC Kconfig dependency |
| `CONFIG_PCI` | `bool "PCI support"` at `drivers/pci/Kconfig` | `=y` explicit at `arch/x86/configs/x86_64_defconfig:124` | Builds the PCI MSI and MSI-X paths |
| `CONFIG_AMD_IOMMU` | `bool "AMD IOMMU support"` at `drivers/iommu/amd/Kconfig:3` | `=y` explicit at `arch/x86/configs/x86_64_defconfig:230` | Selects the generic PCI MSI option |
| `CONFIG_X86_LOCAL_APIC` | `def_bool y` at `arch/x86/Kconfig:1102`, `depends on X86_64 \|\| SMP \|\| X86_UP_APIC \|\| PCI_MSI`, `select IRQ_DOMAIN_HIERARCHY` | Enabled by default; absent as an explicit defconfig line | Builds local APIC setup and vector management |
| `CONFIG_X86_IO_APIC` | `def_bool y` at `arch/x86/Kconfig:1114`, `depends on X86_LOCAL_APIC \|\| X86_UP_IOAPIC` | Enabled by default; absent as an explicit defconfig line | Builds `arch/x86/kernel/apic/io_apic.c` |
| `CONFIG_X86_X2APIC` | `bool`, `default y` at `arch/x86/Kconfig:460`, `depends on X86_LOCAL_APIC && X86_64 && (IRQ_REMAP \|\| HYPERVISOR_GUEST)` | Enabled by default, dependency satisfied by `CONFIG_HYPERVISOR_GUEST=y`; absent as an explicit defconfig line | Builds MSR-based local APIC access and interrupt-remapping setup |
| `CONFIG_PCI_MSI` | `bool "Message Signaled Interrupts (MSI and MSI-X)"` at `drivers/pci/Kconfig:44`, `select GENERIC_MSI_IRQ` at line 46 | Enabled by `select PCI_MSI` from `CONFIG_AMD_IOMMU=y` at `drivers/iommu/amd/Kconfig:6`; absent as an explicit defconfig line | Builds `drivers/pci/msi/msi.c` |
| `CONFIG_GENERIC_MSI_IRQ` | `bool` at `kernel/irq/Kconfig:87`, `select IRQ_DOMAIN_HIERARCHY` at line 89, `select`ed by `PCI_MSI` at `drivers/pci/Kconfig:46` | Enabled by that select; absent as an explicit defconfig line | Provides generic MSI irq domain support |
| `CONFIG_IRQ_DOMAIN` | `bool` at `kernel/irq/Kconfig:52`, `select`ed by `IRQ_DOMAIN_HIERARCHY` at `kernel/irq/Kconfig:64` | Enabled through the local APIC option's `select IRQ_DOMAIN_HIERARCHY` at `arch/x86/Kconfig:1105`; absent as an explicit defconfig line | Provides irq-domain translation APIs |
| `CONFIG_IRQ_FORCED_THREADING` | `bool` at `kernel/irq/Kconfig:106`, `select`ed at `arch/x86/Kconfig:309` | Enabled by that select; absent as an explicit defconfig line | Compiles forced-threading support, active only with the `threadirqs` boot parameter |
| `CONFIG_SPARSE_IRQ` | `bool "Support sparse irq numbering" if MAY_HAVE_SPARSE_IRQ` at `kernel/irq/Kconfig:109`, `select`ed at `arch/x86/Kconfig:320` | Enabled by that select; absent as an explicit defconfig line | Individual irq descriptor allocation and irq number lookup |

`CONFIG_X86_FRED` deserves emphasis. It is defined at `arch/x86/Kconfig:552` with no default and is absent from `arch/x86/configs/x86_64_defconfig`, so it is **disabled** in the reference build. It can be selected by `KVM_INTEL` at `arch/x86/kvm/Kconfig:105` through `select X86_FRED if X86_64` at line 108, but that selecting option is also absent from the defconfig. The FRED code in `arch/x86/kernel/fred.c` is compiled only when the symbol is enabled; the IDT path described in sections 10.3.1 and 10.3.5 is the active one here.

There is no `CONFIG_WORKQUEUE` symbol in this tree. Workqueues are unconditionally built, and `CONFIG_IRQ_WORK` governs only the separate irq-work mechanism. There is likewise no `CONFIG_NMI` symbol: NMI support is part of the architecture code selected by `CONFIG_X86_LOCAL_APIC` and the interrupt-chip capabilities, not a standalone Kconfig option. Inventing either label would misdescribe the build.

`CONFIG_PREEMPT_RT` changes several branches in `kernel/softirq.c` and `include/linux/interrupt.h`, including how softirqs are invoked and how bottom-half disabling is tracked. It is absent from the reference defconfig, so this chapter describes the generic path. If a downstream build enables it, the softirq invocation and workqueue execution details differ; the delivery path through the IDT and the local APIC does not.

## 10.6 Further reading

These documents are part of the kernel source tree and describe adjacent contracts. They are starting points rather than substitutes for the source files cited above; the code remains authoritative where a document lags a change.

- `Documentation/core-api/genericirq.rst` — the generic irq layer: descriptors, chips, flow handlers, and the semantics of masking and end-of-interrupt.
- `Documentation/core-api/irq/irq-domain.rst` — how hardware interrupt numbers are translated into Linux irq numbers, including hierarchical domains.
- `Documentation/core-api/workqueue.rst` — the workqueue design, including concurrency-managed worker pools, affinity scopes, and the difference between bound and unbound queues.
- `Documentation/arch/x86/entry_64.rst` — the x86-64 entry conventions that connect the IDT gate to the C handlers described in section 10.3.5.
- `Documentation/arch/x86/x86_64/fred.rst` — the hardware event-delivery model that `arch/x86/kernel/fred.c` implements.

A final orientation note for readers moving between the source and this chapter. The interrupt path is spread across four layers that are worth reading in this order: `arch/x86/kernel/irq.c` for the architecture entry and vector lookup, `kernel/irq/irqdesc.c` and `kernel/irq/chip.c` for descriptor dispatch and flow handlers, `kernel/irq/manage.c` for registration and threading, and `kernel/softirq.c` with `kernel/workqueue.c` for deferral. The local APIC and I/O APIC setup code in `arch/x86/kernel/apic/apic.c` and `arch/x86/kernel/apic/io_apic.c` is mostly controller programming; read it after the generic layer, because the reason for each register write is clearer once the flow handler that triggers it is understood. The FRED code in `arch/x86/kernel/fred.c` is short and can be read last, with the caveat that it is not compiled in the reference build.

The most useful single debugging entry point is `/proc/interrupts`, whose x86-64 content is assembled by `arch_show_interrupts()` at `arch/x86/kernel/irq.c:176` from the `irq_stat_info` table at line 79. Only rows whose bit is set in `irq_stat_count_show`, computed by `irq_init_stats()` at line 133 and enabled on demand by `irq_stat_inc_and_enable()` at line 166, are printed. It shows the per-CPU counts for NMI, local timer, spurious interrupts, performance interrupts, rescheduling IPIs, TLB shootdowns, and device irqs, and it makes visible the distinction between a device vector and a system vector that this chapter has emphasized throughout. When a driver's handler is not being called, the sequence that usually localizes the problem is to check that the irq number is mapped in the domain, that `vector_irq` contains the descriptor, that the flow handler is appropriate for the trigger type, and that the action's flags matched the line's existing configuration.
