# Chapter 11: Time and timers

This chapter follows a clock reading from a hardware counter into the kernel timekeeper, and a timer from its arming call through the clocksource and clockevent layers to the callback that fires it. This chapter implements its own material and consumes C3 via [Chapter 5, Scheduling](05-scheduling.md) and C5 via [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md).

Validated against: Linux 7.4 (x86_64)

## 11.1 Two hardware roles: clocksource and clockevent

A kernel has to answer two questions that the hardware never answers for it. The first is *what time is it now?* The second is *when should this code run?* They sound like one question, but the kernel treats them as two separate subsystems because the hardware provides two separate capabilities. A counter that can be read cheaply answers the first question; a device that can interrupt at a programmed moment answers the second. On x86-64 the time-stamp counter (TSC) is the usual answer to both, but it is accessed through two different software layers, and those layers can select different hardware on different machines. Almost everything in this chapter exists to manage the gap between "a counter is ticking" and "the kernel has a stable, monotonic view of time and a reliable way to schedule a future event."

The difficulty is not reading a register. It is that counters have finite width, run at frequencies that do not divide cleanly into nanoseconds, can be unstable when a processor changes frequency or migrates between sockets, and may stop in a deep idle state. Interrupts have their own problems: a device may not support one-shot programming, may be shared between processors, or may be powered down when the core it serves is asleep. The kernel's time subsystem is a set of policies for choosing among imperfect hardware, converting between counter cycles and nanoseconds, and preserving the illusion that time is continuous and timers are punctual.

The first abstraction is the **clocksource**: a monotonically increasing counter with a read method, a rating, and a documented maximum width. The kernel registers every clocksource it discovers into a list, picks the highest-rated one that is stable enough for the current mode, and exposes its reading through the timekeeper. On x86-64 the TSC is the normal clocksource, but a platform may also offer the ACPI power-management timer or a paravirtualized clock. The choice is made at boot and can be revisited when the watchdog detects instability or when the user overrides it with a boot parameter.

The second abstraction is the **clock event device**, represented by `struct clock_event_device`: a device that can generate an interrupt at a programmed time or at a fixed periodic rate. The local APIC timer and the TSC-deadline facility are the two common x86-64 examples. The kernel registers these devices, chooses one per CPU as the tick device, and programs it either periodically or in one-shot mode. One-shot mode is the foundation of both high-resolution timers and tickless operation: instead of receiving an interrupt every fixed interval, the CPU asks to be interrupted exactly when the next timer is due.

> **Concept anchor (C5):** At the operating-system level, asynchronous hardware and software events interrupt the current context; deferred work separates urgent work, which must run immediately, from late work, which can safely wait. The kernel must therefore provide an interrupt path that captures the event at the moment it arrives and a deferral mechanism that runs the non-urgent remainder later in a safer context. A clockevent device is precisely such an asynchronous source: it is programmed to interrupt at a chosen instant, and its handler runs in interrupt context while the classic timer wheel's work is deferred to a softirq. The IDT delivery, vector handling, and softirq dispatch that implement that split are owned by [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md); this chapter uses them without re-deriving them.

Keeping the two roles distinct is essential. A clocksource is read, never programmed. A clockevent device is programmed, and its own counter is not used to compute wall time. Confusing them leads to the common mistake of assuming that the timer that woke a CPU is also the clock that measured how long it slept; in general it is not, and the tick code explicitly reads the clocksource again on exit from idle to find out how much time actually passed.

### 11.1.1 The layers above the hardware

Three layers sit above the two hardware abstractions, and this chapter follows all of them.

- **Timekeeping** converts clocksource cycles into nanoseconds, maintains the offsets between `CLOCK_REALTIME`, `CLOCK_MONOTONIC`, `CLOCK_MONOTONIC_RAW`, `CLOCK_BOOTTIME`, and `CLOCK_TAI`, and publishes a sequence-counted snapshot that readers can copy without taking a lock. The central object is `struct timekeeper` in `include/linux/timekeeper_internal.h`. The fast read path is deliberately lockless; the update path is serialized and runs once per tick or once per high-resolution event.
- **Timers** are the scheduling layer. There are two implementations with very different properties. High-resolution timers, or hrtimers, store expiry in nanoseconds in a per-CPU red-black tree and are serviced by a clockevent interrupt. The classic timer wheel stores expiry in jiffies in a hierarchical bucket array and is serviced by a softirq. Both are live in 7.4, and the choice depends on the precision the caller needs.
- **The tick** is the periodic heartbeat that drives timekeeping updates, scheduler accounting, and low-resolution timer expiry in the absence of a better mechanism. When high-resolution timers are active, the periodic tick is replaced by an hrtimer emulating it. When a CPU is idle, the tick can be stopped entirely; when a CPU is running a single task with full dynticks enabled, the tick can be stopped there too.

> **Concept anchor (C3):** At the operating-system level, CPUs are shared by time: scheduling policy decides which runnable context advances and on which CPU, and that policy is distinct from the mechanism that switches one context for another. The kernel must therefore supply accounting that tells the scheduler how much time each context has consumed and a mechanism that can run scheduler work at the right moments. The periodic tick described here is one such source: `update_process_times()` feeds `sched_tick()` for accounting and bandwidth control, and a stopped tick changes when those updates arrive. The scheduler classes, runqueues, and policy decisions that consume this timing are owned by [Chapter 5, Scheduling](05-scheduling.md); this chapter describes the clock and timer machinery that feeds them, not the policy itself.

The user-visible POSIX clocks and timers are a thin policy layer over these mechanisms. `CLOCK_REALTIME` and `CLOCK_MONOTONIC` map to hrtimer clock bases through `struct k_clock`; the classic timer wheel remains the workhorse for timeouts that can tolerate jiffy granularity. Time namespaces add a per-namespace offset to the monotonic and boottime clocks so containers can see a shifted clock without changing the host's timekeeper.

### 11.1.2 Where this chapter fits

This chapter consumes the interrupt-context description of [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md). The clockevent interrupt is delivered through the same IDT, local APIC, and generic irq path described there, and the low-resolution timer wheel is serviced by `TIMER_SOFTIRQ`, which is one of the softirqs described in that chapter. This chapter stops at the point where an interrupt has been delivered to a clock event handler; it does not re-derive vector allocation, irq domains, or softirq invocation.

It also links to [Chapter 06, System calls and entry](06-system-calls-and-entry.md) for the vDSO clock path. The timekeeper publishes the data that the vDSO copies into userspace, but the mechanism that maps a vDSO page into a process and the convention by which userspace reads it belong to that chapter. This chapter names the timekeeper fields that feed that path and does not describe the entry code again.

The chapter produces canonical names used elsewhere in the book. `struct clocksource`, `struct clock_event_device`, `struct hrtimer`, `struct timer_base`, `hrtimer_start()`, `mod_timer()`, `update_wall_time()`, and `ktime_get()` are the anchors that later chapters refer to. [Chapter 05, Scheduling](05-scheduling.md) uses the tick for scheduler accounting and bandwidth timers; [Chapter 12, Synchronization](12-synchronization.md) owns the memory-ordering and RCU rules that the lockless timekeeper read path relies on; [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md) owns the timing of writeback and block-I/O completion. Time namespaces are one member of the wider namespace family described in [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md); this chapter explains only the time-specific offsets. Tracing of timer events is owned by [Chapter 28, Tracing and observability](28-tracing-and-observability.md).

### 11.1.3 The two selection paths at a glance

The diagram below is the first required diagram. It shows the two independent selection processes that must both succeed before a timer can fire at nanosecond precision: a clocksource must be chosen to measure time, and a clockevent device must be chosen to interrupt. The high-resolution switch happens only after both are in place.

```mermaid
flowchart TD
    A["Hardware: counter and interrupt device discovered"] --> B["clocksource_register_hz() / clocksource_register_khz()"]
    A --> C["clockevents_config_and_register()"]
    B --> D["__clocksource_register_scale(): compute mult/shift, max_idle_ns"]
    D --> E["clocksource_enqueue(): sort clocksource_list by rating"]
    E --> F["clocksource_select() -> __clocksource_select()"]
    F --> G{"tick_oneshot_mode_active()?"}
    G -->|"no"| H["clocksource_find_best(): highest rating"]
    G -->|"yes"| I["clocksource_find_best(): highest rating with CLOCK_SOURCE_VALID_FOR_HRES"]
    H --> J["timekeeping_notify(best)"]
    I --> J
    J --> K["curr_clocksource = best; timekeeper reads new source"]
    C --> L["clockevents_register_device() -> tick_check_new_device()"]
    L --> M["tick_setup_device(): choose per-CPU tick device"]
    M --> N{"CLOCK_EVT_FEAT_ONESHOT and one-shot mode allowed?"}
    N -->|"no"| O["tick_setup_periodic(): periodic tick via tick_handle_periodic()"]
    N -->|"yes"| P["clockevents_switch_state(...ONESHOT)"]
    P --> Q["tick_check_oneshot_change(): hrtimer_switch_to_hres()"]
    Q --> R["tick_setup_sched_timer(): emulate tick with hrtimer"]
    K --> S["High-resolution timers active"]
    R --> S
    F -.->|"watchdog marks unstable"| T["clocksource_mark_unstable() -> clocksource_select_fallback()"]
    T --> F
```

The important asymmetry is that clocksource selection is global while clockevent selection is per CPU. There is one `curr_clocksource` for the whole machine, but each CPU has its own `struct tick_device`. A machine can therefore run a single TSC clocksource while different CPUs use different clockevent devices, which is exactly what happens when some cores support TSC deadline and others fall back to the local APIC timer.

### 11.1.4 Three ways of representing time

The kernel uses three representations, and mixing them up is a common source of confusion.

**Cycles** are the raw counter value of the selected clocksource. They are converted to nanoseconds with `clocksource_cyc2ns()`, a multiply and shift defined in `include/linux/clocksource.h`. The conversion is only valid for *deltas*, not for absolute values, because a 64-bit counter at a few gigahertz wraps in a matter of years and the multiplication would overflow for absolute readings.

**Nanoseconds** are represented by `ktime_t`, a signed 64-bit count of nanoseconds defined in `include/linux/ktime.h`. This is the native type of hrtimers and of the timekeeper's internal arithmetic. Its range is roughly 292 years, which is ample for relative durations but requires care when representing wall-clock seconds since the epoch; the timekeeper stores wall time as seconds plus a nanosecond remainder instead.

**Jiffies** are the tick-count representation defined in `include/linux/jiffies.h`. The global `jiffies_64` variable is incremented by `do_timer()` once per tick. The classic timer wheel indexes by jiffies, so its granularity is one tick — about 1 ms at `CONFIG_HZ_1000`, which is `=y` explicitly at `arch/x86/configs/x86_64_defconfig:43`, longer at lower tick rates. Jiffies are cheap and robust but unsuitable for precision work, which is why hrtimers exist.

The relationship between these representations is the subject of much of the code that follows. A clocksource reading is turned into a `ktime_t` by the timekeeper; an hrtimer expiry is a `ktime_t`; a timer wheel expiry is a jiffies value derived from the same underlying clock. When the tick is stopped, the kernel must reconstruct how many jiffies would have elapsed from the clocksource before it can safely run timer-wheel entries, a procedure called *forwarding* the timer base.

## 11.2 Key data structures

### 11.2.1 `struct clocksource`

`struct clocksource` is defined at `include/linux/clocksource.h:121`. Its fields fall into four groups.

The conversion group holds `read`, a callback of type `u64 (*)(struct clocksource *)`; `mask`, the width of the counter expressed as a bit mask; `mult` and `shift`, the scaled-math factors that convert cycles to nanoseconds; and `freq_khz`, the nominal frequency. `maxadj` bounds how far NTP may adjust the mult factor, `uncertainty_margin` records how much doubt the watchdog has about the source, and `max_cycles` and `max_raw_delta` bound how large a delta the conversion may safely accept. These values are computed at registration by `__clocksource_register_scale()` rather than supplied by the driver, which is why drivers call one of the registration helpers instead of filling them in by hand.

The identity group holds `name`, a `list_head` used to queue the source on the global `clocksource_list`, an `id` of type `enum clocksource_ids`, a `vdso_clock_mode` describing whether and how the source is exported to the vDSO, and `flags`. The flags in `include/linux/clocksource.h` include `CLOCK_SOURCE_IS_CONTINUOUS`, `CLOCK_SOURCE_MUST_VERIFY`, `CLOCK_SOURCE_WATCHDOG`, `CLOCK_SOURCE_VALID_FOR_HRES`, `CLOCK_SOURCE_UNSTABLE`, `CLOCK_SOURCE_SUSPEND_NONSTOP`, `CLOCK_SOURCE_RESELECT`, and `CLOCK_SOURCE_VERIFY_PERCPU`. The `CLOCK_SOURCE_VALID_FOR_HRES` bit is the one that matters most to this chapter: `clocksource_find_best()` refuses to select a source without it when one-shot mode is active.

The snapshot and lifecycle group holds `read_snapshot`, `enable`, `disable`, `suspend`, `resume`, `mark_unstable`, and `tick_stable` callbacks. `read_snapshot()` returns the timekeeping-relevant cycle value and stores the raw counter value in a `struct clocksource_hw_snapshot`, which lets snapshot consumers validate that two readings came from the same hardware clock. The watchdog calls `mark_unstable()` when it observes a source drifting from a reference or from another CPU; the timekeeper calls `tick_stable()` when the source has been verified again. A `struct clocksource_base *base` points to an optional hardware abstraction described in the next section.

The private group is compiled only under `CONFIG_CLOCKSOURCE_WATCHDOG`, which is defined at `kernel/time/Kconfig:9` and selected by x86 at `arch/x86/Kconfig:157`, so it is enabled in the reference build. It holds `wd_list`, `cs_last`, `wd_last`, and `wd_cpu`, the bookkeeping used to compare this source against the watchdog clock and to record the CPU running the inter-CPU skew check. `owner` keeps a module reference while the source is registered.

The `rating` field is the policy knob. Higher-rated sources win selection; a source that is known to be unstable can be demoted with `clocksource_change_rating()` so that the next selection picks something else. The list is ordered by descending rating, and `clocksource_find_best()` simply walks it from the front, which is why selection is inexpensive.

### 11.2.2 `struct clocksource_base` and clocksource identities

`struct clocksource_base` is defined at `include/linux/clocksource.h:341`. It describes the hardware clock on which a clocksource is based, with an `id`, a nominal `freq_khz` in kHz, an `offset` between the base clock and the clocksource, and a `numerator` and `denominator` giving the ratio between them. This abstraction exists because modern snapshot interfaces need to validate that two readings came from the same underlying hardware clock; a driver can attach a base with a stable identity even when the clocksource itself is one of several views of that clock.

The identity is an `enum clocksource_ids` declared in `include/linux/clocksource_ids.h:6`. Values include `CSID_GENERIC`, `CSID_X86_TSC_EARLY`, `CSID_X86_TSC`, and `CSID_X86_ART`. The early TSC entry matters during boot: before the TSC has been marked stable, the kernel can still use it through a source identified as `CSID_X86_TSC_EARLY`, but snapshot consumers can tell that it has not yet been validated. The `id` field on `struct clocksource` is separate from `name`: the name is for humans and the boot override, while the id is for code that needs to know which hardware produced a reading.

### 11.2.3 `struct clock_event_device`

`struct clock_event_device` is defined at `include/linux/clockchips.h:103`. It is a larger and more stateful object than `struct clocksource`, because a clockevent device must be programmed and can be in one of several states.

The programming methods are `set_next_event`, which accepts a raw counter latch; `set_next_ktime`, which accepts a `ktime_t`; and `event_handler`, the callback invoked when the device interrupts. `next_event` caches the currently programmed expiry so the core can detect reprogrammings that are already in the past. `mult`, `shift`, `min_delta_ns`, `max_delta_ns`, `min_delta_ticks`, and `max_delta_ticks` bound the conversion between nanoseconds and device ticks; `clockevent_delta2ns()` and `clockevents_calc_mult_shift()` compute them.

The state methods are `set_state_periodic`, `set_state_oneshot`, `set_state_oneshot_stopped`, `set_state_shutdown`, and `tick_resume`. They are invoked through `clockevents_switch_state()`, which updates `state_use_accessors` only after the driver method succeeds. The states are `CLOCK_EVT_STATE_DETACHED`, `CLOCK_EVT_STATE_SHUTDOWN`, `CLOCK_EVT_STATE_PERIODIC`, `CLOCK_EVT_STATE_ONESHOT`, and `CLOCK_EVT_STATE_ONESHOT_STOPPED`; the inline helpers `clockevent_state_oneshot()` and friends in the same header test them. The `oneshot_stopped` state is significant for tickless operation: it tells the device that no further events are expected, allowing hardware to be powered down.

The `features` bitmask declares capabilities. `CLOCK_EVT_FEAT_PERIODIC` means the device can generate a fixed-rate interrupt; `CLOCK_EVT_FEAT_ONESHOT` means it can be programmed for a single future time; `CLOCK_EVT_FEAT_KTIME` means it accepts `set_next_ktime()` directly; `CLOCK_EVT_FEAT_C3STOP` means the device stops in a deep idle state and therefore needs a broadcast fallback; `CLOCK_EVT_FEAT_DYNIRQ` means the device's irq affinity can be changed at runtime. The `retries` field counts how many times the core has had to reprogram an event that was already in the past, which is a useful diagnostic when a timer device is marginally too slow to program. `rating`, `name`, `irq`, `bound_on`, `cpumask`, `list`, and `owner` complete the object. A device whose `cpumask` covers one CPU is per-CPU; a device with a wider mask can serve several CPUs but must be bound to one, which is what `bound_on` records. The `broadcast`, `suspend`, and `resume` callbacks give the core a way to move event delivery to another device and to save and restore device state across system suspend.

### 11.2.4 `struct timekeeper` and the read base

`struct timekeeper` is defined at `include/linux/timekeeper_internal.h:146`. It is the authoritative in-kernel view of time, updated by the timekeeping core and read through a sequence count so that readers never see a half-updated value.

The first cache line holds `tkr_mono`, a `struct tk_read_base` defined at `include/linux/timekeeper_internal.h:50`, which caches the clocksource pointer, the cycle and nanosecond bases, and the mult and shift factors needed for the fast monotonic read. Readers of `ktime_get()` touch only this cache line. The second cache line holds `xtime_sec` (the seconds part of `CLOCK_REALTIME`), `ktime_sec` (the seconds part of `CLOCK_MONOTONIC`), `wall_to_monotonic` (the offset from wall time to monotonic time), and the offsets `offs_real`, `offs_boot`, `offs_tai`, and `offs_aux`. The union of `offs_tai` and `offs_aux` reflects that auxiliary timekeepers use the same slot for a different purpose. `coarse_nsec` supports the coarse clocks, and `id` identifies this timekeeper.

The third cache line holds `tkr_raw` and `raw_sec`, the read base and seconds for `CLOCK_MONOTONIC_RAW`, which is deliberately not adjusted by NTP. The remaining fields are internal: `cs_id`, `cs_ns_to_cyc_mult`, `cs_ns_to_cyc_shift`, `cs_ns_to_cyc_maxns`, and `cs_tick_adj` support the inverse nanosecond-to-cycle conversion used by coarse clock reads and timekeeping initialization; `clock_was_set_seq`, `cs_was_changed_seq`, and `clock_valid` invalidate cached reads after a clock set or a clocksource change and guard a partially initialized timekeeper; the union of `monotonic_to_boot` and `monotonic_to_aux` accelerates the vDSO updates for boottime and auxiliary clocks; and `cycle_interval`, `xtime_interval`, `raw_interval`, `next_leap_ktime`, `ntp_tick`, `ntp_error`, `ntp_error_shift`, and `ntp_err_mult` implement NTP discipline and leap-second handling.

The layout comment in the header is worth reading in full: it explains that the cacheline order is optimized for the `ktime_get()` family, with the sequence count prepended by the enclosing `tk_core` object. The lockless read protocol is a canonical example of seqlock use; its memory-ordering rules are owned by [Chapter 12, Synchronization](12-synchronization.md) and are not repeated here.

### 11.2.5 `struct hrtimer`

`struct hrtimer` is defined at `include/linux/hrtimer_types.h:41`. It is a small object, because hrtimers are embedded in many other structures and created in large numbers.

- `node` is a `struct timerqueue_linked_node`, declared at `include/linux/timerqueue_types.h:17`, whose `expires` member holds the absolute expiry in the hrtimer's internal representation. A timerqueue is a red-black tree with a cached leftmost node, which makes finding the next expiry cheap. The value in `node.expires` includes any slack added for range timers.
- `_softexpires` is the earliest expiry the caller requested. For a normal timer it equals `node.expires`; for a range timer the difference is the slack window.
- `function` is the callback, of type `enum hrtimer_restart (*)(struct hrtimer *)`. It returns `HRTIMER_NORESTART` or `HRTIMER_RESTART`, the two values of `enum hrtimer_restart` declared at `include/linux/hrtimer_types.h:13`.
- `base` points to the `struct hrtimer_clock_base` that owns the timer. It is set on enqueue and cleared on dequeue, while the separate `is_queued` boolean records whether the timer is on a queue.
- `is_rel`, `is_soft`, `is_hard`, and `is_lazy` are small flags. `is_rel` records that the timer was armed relative to now; `is_soft` and `is_hard` select the context in which the callback runs, corresponding to `HRTIMER_MODE_SOFT` and `HRTIMER_MODE_HARD` in `enum hrtimer_mode` at `include/linux/hrtimer.h:43`. **Since 7.4:** `is_lazy` marks a frequently rearmed timer for which clockevent reprogramming can be skipped via `HRTIMER_MODE_LAZY_REARM`.

The header comment states a rule that is easy to miss: a hrtimer must be initialized with `hrtimer_setup()`, defined at `kernel/time/hrtimer.c:1964`, which takes the callback, a clock id, and a mode. The old pattern of initializing selected fields by hand is not supported. `hrtimer_setup_on_stack()` is the corresponding helper for short-lived timers, and `destroy_hrtimer_on_stack()` releases them.

### 11.2.6 Hrtimer clock bases and CPU bases

**Since 7.4:** `struct hrtimer_clock_base` is defined at `include/linux/hrtimer_bases.h:28`, the header that replaced the older internal definitions header. It holds a pointer back to `cpu_base`, an `index` used to locate the base within the CPU's array, the `clockid` it implements, a `seqcount_raw_spinlock_t seq` that protects callback execution against cancellation, `expires_next` for the earliest event on this clock, a `running` pointer to the timer whose callback is in progress, the `active` timerqueue head of type `struct timerqueue_linked_head`, and an `offset` from the base clock to the monotonic base. The enum `hrtimer_base_type` at `include/linux/hrtimer_bases.h:39` lists `HRTIMER_BASE_MONOTONIC`, `HRTIMER_BASE_REALTIME`, `HRTIMER_BASE_BOOTTIME`, `HRTIMER_BASE_TAI`, their four soft variants, and `HRTIMER_MAX_CLOCK_BASES`.

`struct hrtimer_cpu_base` is defined at `include/linux/hrtimer_bases.h:83`. It is allocated per CPU as `hrtimer_bases` at `kernel/time/hrtimer.c:107` and contains `lock`, `cpu`, `active_bases`, `clock_was_set_seq`, and flags including `hres_active`, `hang_detected`, `softirq_activated`, `online`, `deferred_rearm`, and `deferred_needs_update`. `expires_next` is the absolute time of the next event to program into the clockevent device, and `next_timer` is a hint used to speed up removal. `softirq_expires_next` and `softirq_next_timer` do the same job for softirq-based timers, while `deferred_expires_next` caches the next expiry for deferred reprogramming. The `csd` field carries a `call_single_data_t` used when remote CPUs enqueue earlier timers. The `clock_base` array holds all the per-clock bases. Under `CONFIG_HIGH_RES_TIMERS`, the structure also carries `nr_events`, `nr_retries`, `nr_hangs`, and `max_hang_time` for the hang detector; under `CONFIG_PREEMPT_RT` it carries `softirq_expiry_lock` and `timer_waiters`. `CONFIG_PREEMPT_RT` is absent from the reference defconfig and is therefore disabled in the build validated here; the generic path described in this chapter is the one that runs.

The separation of hard and soft bases is what makes `HRTIMER_MODE_SOFT` work. A soft-mode timer is still expired from the hrtimer interrupt, but its callback is deferred to `HRTIMER_SOFTIRQ` so it can run with fewer restrictions. Hard-mode timers run in the interrupt itself, which matters on real-time builds where softirq processing may be threaded.

### 11.2.7 `struct timer_list` and `struct timer_base`

`struct timer_list` is defined at `include/linux/timer_types.h:8`. It has an `hlist_node entry` for the bucket list, an `unsigned long expires` in jiffies, a `void (*function)(struct timer_list *)` callback, a `u32 flags` field, and a `lockdep_map` when `CONFIG_LOCKDEP` is enabled. `CONFIG_LOCKDEP` is absent as an explicit line in `arch/x86/configs/x86_64_defconfig` and is not enabled in the reference build, so the field is not present there.

The flags include `TIMER_DEFERRABLE`, which prevents the timer from waking an idle CPU; `TIMER_PINNED`, which forces expiry on the enqueueing CPU; and `TIMER_IRQSAFE`, which runs the callback with interrupts disabled and is reserved for narrow workqueue locking cases. The initialization macro `timer_setup()` attaches the callback and flags; the modern callback signature takes the `struct timer_list *` itself, which removes the old opaque-data pattern.

`struct timer_base` is defined at `kernel/time/timer.c:251`. It is the per-CPU container for the timer wheel and the object that serializes expiry. Its fields are `lock`, a `raw_spinlock_t`; `running_timer`, the timer currently being executed; `clk`, the jiffies value the wheel is currently aligned to; `next_expiry`, the earliest jiffies value at which this base needs attention; `cpu`; the booleans `next_expiry_recalc`, `is_idle`, and `timers_pending`; `pending_map`, a bitmap with one bit per bucket; and `vectors`, the array of bucket heads. Under `CONFIG_PREEMPT_RT` it additionally has `expiry_lock` and `timer_waiters`. The whole structure is cacheline aligned because several of its fields are touched on every timer operation.

The number of bases depends on configuration. With `CONFIG_NO_HZ_COMMON`, determined by `NR_BASES` at `kernel/time/timer.c:195`, there are three: `BASE_LOCAL` for pinned timers, `BASE_GLOBAL` for non-pinned timers that must be retained while the CPU is idle, and `BASE_DEF` for deferrable timers that should not wake the CPU. Without it there is one base, `BASE_DEF`. The static per-CPU array is `timer_bases[NR_BASES]`.

### 11.2.8 The wheel geometry

The timer wheel is a hierarchical bucket array defined by constants at `kernel/time/timer.c:168` through `kernel/time/timer.c:182`. `LVL_BITS` is 6, so `LVL_SIZE` is 64 buckets per level. `LVL_DEPTH` is 9 when `HZ` is greater than 100 and 8 otherwise; the reference build uses 9. `WHEEL_SIZE` is `LVL_SIZE * LVL_DEPTH`, so 576 buckets. Each level has a different granularity: level 0 covers 0–63 ms at 1 ms granularity for `HZ=1000`, level 1 covers 64–511 ms at 8 ms, level 2 covers roughly 0.5–4 s at 64 ms, and each subsequent level multiplies the granularity by eight. The full table is in the comment above the constants.

`WHEEL_TIMEOUT_CUTOFF` and `WHEEL_TIMEOUT_MAX` define the maximum capacity of the wheel. A timer whose expiry is farther out than the cutoff is placed in the last level and will be expired early, at the maximum timeout, rather than being recascaded into finer levels. That design decision is the subject of the note below.

> **Then and now:** The 2.6-era timer wheel cascaded timers from coarse levels back into finer ones as they approached expiry, and the implementation carried explicit `cascade()` calls that moved whole buckets. That mechanism is gone in Linux 7.4. The comment at `kernel/time/timer.c:94` states plainly that there is no cascading anymore: the granularity of each level provides implicit batching, and timers beyond the last level are force-expired at the wheel maximum. The practical consequence is that the classic timer wheel is explicitly a timeout mechanism, not a precision scheduler; callers that need exact expiry use hrtimers instead. The API surface also changed with it: `timer_setup()` supplies the callback directly, and the callback receives its own `struct timer_list *`.

The geometry explains why `struct timer_base` carries `clk` and `next_expiry` separately. `clk` is the wheel's position, advanced one step each time expired buckets are collected; `next_expiry` is a cached hint that lets `run_local_timers()` decide whether to raise `TIMER_SOFTIRQ` without taking the lock. When a CPU has been idle, `clk` lags behind `jiffies` and must be advanced by `forward_timer_base()` before any new timer is enqueued or any bucket is collected.

### 11.2.9 `struct tick_sched`

`struct tick_sched` is defined at `kernel/time/tick-sched.h:59` and is allocated per CPU. It is the state machine for everything the tick does beyond simply interrupting.

The common fields are `flags` and the jiffies-stall check fields `stalled_jiffies` and `last_tick_jiffies`. The tick handling group holds `sched_timer`, an `struct hrtimer` that emulates the periodic tick when high-resolution mode is active; `last_tick` and `next_tick`, the ktime values of the previous and next emulated tick; `idle_waketime`, when the last wakeup occurred; and `got_idle_tick`, which records whether an interrupt arrived during idle.

The idle entry group holds `idle_entrytime`. The tick stop group holds `last_jiffies`, `timer_expires_base`, `timer_expires`, `next_timer`, `idle_expires`, `idle_calls`, and `idle_sleeps` — these are the values that decide whether stopping the tick is worthwhile and how long the CPU may sleep. Idle-sleep and iowait accounting no longer live in `struct tick_sched`: in 7.4 they are maintained in `struct kernel_cpustat` by `kcpustat_dyntick_stop()` at `kernel/sched/cputime.c:470` and `kcpustat_irq_enter()` at `kernel/sched/cputime.c:519`, which take over when the tick stops or an interrupt arrives. Full dynticks adds an atomic `tick_dep_mask`, a bitmask of reasons the tick must remain active on this CPU, and `check_clocks` tracks clocksource changes that require re-evaluation.

### 11.2.10 POSIX clock and timer objects

`struct k_clock` is defined at `kernel/time/posix-timers.h:10`. It is a method table, one instance per clock id, with `clock_getres`, `clock_set`, `clock_get_timespec`, `clock_get_ktime`, `clock_adj`, `timer_create`, `nsleep`, `timer_set`, `timer_del`, `timer_get`, `timer_rearm`, `timer_forward`, `timer_remaining`, `timer_try_to_cancel`, `timer_arm`, and `timer_wait_running` members. The `clock_get_timespec` method returns time in the current time namespace, while `clock_get_ktime` returns it in the root namespace; that split is what allows a namespaced process to see shifted wall readings without corrupting internal arithmetic.

`struct k_itimer` is defined at `include/linux/posix-timers.h:155`. It represents one POSIX timer created by `timer_create()`. Its read-mostly first cache line holds `t_hash` and `list` for the two indexing structures, `it_id`, `it_clock`, `it_sigev_notify`, `it_pid_type`, `it_signal`, and a pointer `kclock` to the owning method table. The second line holds `it_lock`, `it_status`, `it_sig_periodic`, `it_overrun` and `it_overrun_last`, sequence counters for signal delivery, `it_interval`, the pid or process pointer, an embedded `struct sigqueue`, a `rcuref_t`, and a union `it` containing an hrtimer for realtime timers, a `cpu_timer` for CPU timers, or an `alarm` for alarm timers. A `struct rcu_head` permits deferred freeing.

The clock method tables live in `kernel/time/posix-timers.c`: `clock_realtime` at line 1452, `clock_monotonic` at line 1471, plus `clock_monotonic_raw`, `clock_realtime_coarse`, `clock_monotonic_coarse`, `clock_tai`, and `clock_boottime`. The `posix_clocks` array at line 1537 is indexed by the low bits of the clock id, and `clockid_to_kclock()` at line 1554 performs the lookup, including dynamic ids for per-process and per-thread CPU clocks. CPU timers themselves are implemented in `kernel/time/posix-cpu-timers.c` and entered from `run_posix_cpu_timers()`.

### 11.2.11 `struct time_namespace`

`struct time_namespace` is defined at `include/linux/time_namespace.h:24`. It holds a `user_ns` pointer for ownership, `ucounts` for accounting, an `ns_common` for the generic namespace machinery, an `offsets` member of type `struct timens_offsets` containing `monotonic` and `boottime` offsets, a `vvar_page` pointer for the vDSO data, and a `frozen_offsets` boolean that prevents changes after a task has joined. The `init_time_ns` global represents the root namespace with zero offsets.

The offsets are applied at the boundary between kernel and user time. `do_timens_ktime_to_host()` at `kernel/time/namespace.c:25` converts a caller-supplied ktime from namespace time to host time. `timens_setup_vdso_clock_data()` at `kernel/time/namespace_vdso.c:55` writes the offsets into the vDSO clock data, and `find_timens_vvar_page()` at `kernel/time/namespace_vdso.c:71` is called by the entry code when mapping the vDSO. Namespace creation goes through `clone_time_ns()` at `kernel/time/namespace.c:81` and `copy_time_ns()` at `kernel/time/namespace.c:134`, the latter honoring the `CLONE_NEWTIME` flag. `timens_commit()` at `kernel/time/namespace_vdso.c:139` installs the offsets on a task, and `timens_on_fork()` at `kernel/time/namespace.c:213` inherits them. The proc interface is implemented by `proc_timens_show_offsets()` at `kernel/time/namespace.c:252` and `proc_timens_set_offset()` at `kernel/time/namespace.c:266`.

Because the offsets live in the vDSO data, a namespaced process can read its shifted clock without a syscall. The vDSO mechanism itself is owned by [Chapter 06, System calls and entry](06-system-calls-and-entry.md); this chapter only names the data that the time namespace supplies.

## 11.3 Control flow through named functions

### 11.3.1 Registering a clocksource

Driver code does not build the conversion factors itself. The public entry points are small inline wrappers at `include/linux/clocksource.h`: `__clocksource_register()` at line 271, `clocksource_register_hz()` at line 276, and `clocksource_register_khz()` at line 281. All three funnel into `__clocksource_register_scale()` declared at line 262 and implemented in `kernel/time/clocksource.c`. The first is restricted to the jiffies fallback source and should not be used by ordinary drivers; the header comment says so explicitly. Older material sometimes names a single general registration helper called clocksource_register; no such symbol exists in 7.4, and presenting it as the registration path would be wrong.

`__clocksource_register_scale()` validates the source, computes `mult` and `shift` from the supplied frequency and the desired scale, derives `max_cycles` and `max_idle_ns` from `mask` and `maxadj`, and inserts the source into `clocksource_list` in rating order through `clocksource_enqueue()`. It then calls `clocksource_select()`, which is declared static at `kernel/time/clocksource.c:1170`. During early boot `finished_booting` is false, so `clocksource_find_best()` returns nothing and selection is deferred. The `fs_initcall` `clocksource_done_booting()` at line 1187 flips that flag, runs the watchdog kthread to eliminate unstable sources, and performs the first real selection once the list is populated.

The boot override deserves mention because it surprises people reading `/sys/devices/system/clocksource`. The kernel stores an `override_name` from the `clocksource=` parameter. `__clocksource_select()` at `kernel/time/clocksource.c:1109` checks that name against the list after finding the best candidate, but refuses the override if one-shot mode is active and the requested source lacks `CLOCK_SOURCE_VALID_FOR_HRES`. If the override is unstable it is cleared with a warning; if it is merely unverified the switch is deferred so the watchdog can check it. The final switch goes through `timekeeping_notify()` at `kernel/time/timekeeping.c:1905`, which updates the timekeeper's cached read base and returns an error if the new source cannot be used. Only after that succeeds does `curr_clocksource` change and the kernel print the familiar "Switched to clocksource" message.

### 11.3.2 The watchdog and fallback selection

`CONFIG_CLOCKSOURCE_WATCHDOG` is defined at `kernel/time/Kconfig:9` and selected by `arch/x86/Kconfig:157`, so x86-64 builds include the watchdog. Its main loop is `clocksource_watchdog()` at `kernel/time/clocksource.c:642`, driven by a pinned timer on the boot CPU. **Since 7.4:** The watchdog checks two independent failure modes. `watchdog_check_freq()` at `kernel/time/clocksource.c:440` takes paired watchdog and clocksource samples inside an interrupt-disabled window, allowing up to `WATCHDOG_FREQ_RETRIES` attempts, and compares their nanosecond deltas against a 500 ppm limit when both sources are calibrated or 4000 ppm otherwise. `watchdog_check_cpu_skew()` at `kernel/time/clocksource.c:422` rotates over online CPUs, using per-CPU `watchdog_cpu_data` and `smp_call_function_single_async()` to detect a clocksource whose readings disagree between sockets.

`watchdog_check_result()` at `kernel/time/clocksource.c:604` turns the resulting `enum wd_result` into either a stability confirmation through `clocksource_tick_stable()` and `clocksource_enable_highres()` at lines 529 and 536, or a call to `__clocksource_unstable()` at line 196, which sets `CLOCK_SOURCE_UNSTABLE` and invokes the source's `mark_unstable()` callback. `clocksource_watchdog_kthread()` at `kernel/time/clocksource.c:801` then calls `__clocksource_watchdog_kthread()` at line 776 to demote unstable sources to rating zero and triggers `clocksource_select()` so the next best candidate takes over. The sequence is visible in the kernel log as a warning followed by a second "Switched to clocksource" line.

The watchdog is why `CLOCK_SOURCE_MUST_VERIFY` exists. A source that claims to be continuous but has not been verified cannot be selected in one-shot mode, which prevents an unstable TSC from silently breaking high-resolution timers. The `uncertainty_margin` field bounds how far the kernel trusts a reading before re-verification, and the watchdog's `tick_stable()` callback advances that verified horizon.

### 11.3.3 Registering a clockevent device

A clockevent driver calls `clockevents_config_and_register()` at `kernel/time/clockevents.c:562` with a frequency and minimum and maximum delta values. That helper computes `mult` and `shift` with `clockevents_calc_mult_shift()`, sets the device state to detached, and calls `clockevents_register_device()` at line 501. Registration adds the device to the global list and invokes `tick_check_new_device()` at `kernel/time/tick-common.c:326`.

`tick_check_new_device()` decides whether the new device is better than the one currently installed on the CPU. It considers the rating, whether the device supports one-shot, whether the CPU already has a functional device, and whether the new device can be bound to this CPU. If the device wins, `tick_setup_device()` at `kernel/time/tick-common.c:185` installs it. On the first device for a CPU, that function also assigns `tick_do_timer_cpu` if nobody has taken the do-timer duty, records `tick_next_period`, and starts in `TICKDEV_MODE_PERIODIC`. The old device is detached and the new one activated through `clockevents_exchange_device()` at `kernel/time/clockevents.c:644`. A device that cannot serve the CPU directly is instead handed to `tick_install_broadcast_device()` at `kernel/time/tick-broadcast.c:166` so other CPUs can receive its interrupts through an IPI.

The boot CPU is special under full dynticks. The comment in `tick_setup_device()` explains that the boot CPU stays in periodic mode until `clocksource_done_booting()` has selected a high-resolution clocksource and `timekeeping_notify()` has woken the nohz machinery; a housekeeping CPU takes over `do_timer()` at that point. This is why the first few milliseconds of boot always look periodic even on a machine configured for tickless operation.

### 11.3.4 The periodic tick

In periodic mode the clockevent device's `event_handler` is `tick_handle_periodic()` at `kernel/time/tick-common.c:108`. Each interrupt calls `tick_periodic()` at line 86 for the CPU that owns do-timer duty. That function calls `do_timer()` at `kernel/time/timekeeping.c:2841` to advance `jiffies_64`, and `update_wall_time()` at line 2686 to advance the timekeeper from the clocksource.

`update_wall_time()` calls `timekeeping_advance()` at `kernel/time/timekeeping.c:2675`, which is a thin wrapper around `__timekeeping_advance()` at line 2614. The latter reads the clocksource, computes the delta since the last update with the current mult and shift, accumulates NTP error, applies any pending leap second, and stores the new base in a seqlock-protected critical section. The `TK_ADV_TICK` mode used by the periodic path is distinct from the `TK_ADV_FREQ` mode used by adjtime and the aux-clock mode used by auxiliary timekeepers. The result is a consistent snapshot that `ktime_get()` and the vDSO can read without a lock.

On every CPU, whether or not it owns do-timer duty, `tick_periodic()` calls `update_process_times()` at `kernel/time/timer.c:2469`. That function accounts the tick to the current process, calls `run_local_timers()` to decide whether the timer softirq must be raised, runs RCU's clock interrupt handler, optionally runs irq work, calls `sched_tick()` for scheduler accounting, and, when `CONFIG_POSIX_TIMERS` is enabled, calls `run_posix_cpu_timers()` for expired CPU timers. This single function is the bridge between the tick and most of the other subsystems that need periodic attention; [Chapter 05, Scheduling](05-scheduling.md) owns the details of `sched_tick()`.

`tick_setup_periodic()` at `kernel/time/tick-common.c:152` chooses how the device is programmed. If it declares `CLOCK_EVT_FEAT_PERIODIC` and broadcast one-shot mode is not active, the device is switched to `CLOCK_EVT_STATE_PERIODIC` and simply interrupts at `TICK_NSEC` intervals. Otherwise the device is switched to one-shot and the kernel programs the next period explicitly in a loop, which lets the tick align with a clocksource that is already being used for high-resolution events.

### 11.3.5 Switching to high-resolution and one-shot mode

The transition to high-resolution mode is initiated from `hrtimer_run_queues()` at `kernel/time/hrtimer.c:2291`. When the tick is still periodic, that function calls `tick_check_oneshot_change()` at `kernel/time/tick-sched.c:1600`. If the clock event device supports one-shot and a suitable clocksource has been validated, `hrtimer_switch_to_hres()` at `kernel/time/hrtimer.c:774` runs. It sets `hres_active` on the CPU base, programs the clockevent device for one-shot, and calls `tick_setup_sched_timer()` at `kernel/time/tick-sched.c:1522`.

`tick_setup_sched_timer()` installs `tick_nohz_handler()` at `kernel/time/tick-sched.c:305` as the callback of the `sched_timer` hrtimer, using `CLOCK_MONOTONIC` and `HRTIMER_MODE_ABS_HARD`. It initializes the timer to the next jiffy boundary and arms it. From that point on, the periodic tick is an ordinary hard-mode hrtimer, and the clockevent device is reprogrammed to fire exactly when that timer or any other hrtimer is due. The old periodic handler is replaced by the hrtimer interrupt handler, and the kernel enters true high-resolution mode. In low-resolution mode, `tick_nohz_lowres_handler()` at `kernel/time/tick-sched.c:1429` remains at the clockevent level because the hrtimer infrastructure itself relies on the tick as its backend.

`CONFIG_HIGH_RES_TIMERS=y` is an explicit line at `arch/x86/configs/x86_64_defconfig:6`, so the reference build has the code. The runtime decision still depends on hardware: `hrtimer_hres_enabled` at `kernel/time/hrtimer.c:756` defaults to true and can be overridden by the `highres=` boot parameter parsed by `setup_hrtimer_hres()` at line 761 through the `__setup` entry at line 765. If the clocksource is not marked `CLOCK_SOURCE_VALID_FOR_HRES`, the switch does not happen and the system stays in low-resolution mode with tick granularity. This is the concrete reason the clocksource selection path in section 11.3.1 checks that flag.

When a CPU enters a deep idle state in which its local clockevent device stops, `tick_broadcast_switch_to_oneshot()` at `kernel/time/tick-broadcast.c:1140` arranges for a device on another CPU to deliver the event through an IPI. The `broadcast` callback in `struct clock_event_device` is the driver hook that sends that IPI, and `tick_receive_broadcast()` at `kernel/time/tick-broadcast.c:339` is the receiver. Broadcast is a correctness mechanism, not a performance optimization: without it a CPU could sleep through its own wakeup.

### 11.3.6 Arming a high-resolution timer

The public entry point `hrtimer_start()` is the inline wrapper at `include/linux/hrtimer.h:243`. It supplies a zero range and calls `hrtimer_start_range_ns()` at `kernel/time/hrtimer.c:1528`, which forwards to `__hrtimer_start_range_ns()` at line 1396. The range argument is the slack for range timers; a zero range gives exact expiry.

`__hrtimer_start_range_ns()` first cancels any pending instance of the timer, then converts the requested time to the base clock. For a relative timer, `hrtimer_update_lowres()` at line 1312 adds the current time when high-resolution mode is not active; for an absolute timer the supplied value is used directly. The target base is chosen by `get_target_base()` at line 243: a pinned timer stays on its current CPU, while an unpinned timer may be moved to a less loaded CPU if migration is enabled. The `is_rel`, `is_soft`, `is_hard`, and `is_lazy` flags on the timer are set from the mode bits at this point.

`enqueue_hrtimer()` at `kernel/time/hrtimer.c:1132` inserts the timer into the red-black tree of the chosen clock base and updates `expires_next` if the timer is earlier than the current next event. The CPU base's `active_bases` bit is set so the expiry loop knows which trees to examine. Finally `hrtimer_reprogram()` at line 848 programs the clockevent device with the new `expires_next`, unless the interrupt handler is already running and will reprogram on exit. Reprogramming is skipped when the new expiry is later than the one already programmed, or when `is_lazy` is set and the timer was the programming target, which is a common case and a significant saving.

Cancellation is symmetric. `hrtimer_try_to_cancel()` at `kernel/time/hrtimer.c:1646` removes the timer without waiting; `hrtimer_cancel()` at line 1780 waits for a running callback to finish first. The `seqcount_raw_spinlock_t` in the clock base is what makes the wait reliable: a callback increments the sequence count, and a canceller that observes a running timer can spin until the sequence changes. On real-time builds the `timer_waiters` counter and `softirq_expiry_lock` take over that role; those fields are absent in the reference build.

### 11.3.7 Hrtimer expiry

When high-resolution mode is active, the clockevent interrupt reaches `hrtimer_interrupt()` at `kernel/time/hrtimer.c:2225`. The function is careful about ordering. It locks `cpu_base->lock`, sets `cpu_base->expires_next` to `KTIME_MAX` so migration code cannot enqueue into the queue being drained, raises `HRTIMER_SOFTIRQ` if any soft timer is due, and calls `__hrtimer_run_queues()` at line 2110 with `HRTIMER_ACTIVE_HARD`.

`__hrtimer_run_queues()` walks each active clock base, compares `now` against the leftmost node, and calls `__run_hrtimer()` at line 2037 for every expired timer. That function removes the timer from the tree, clears its `base` pointer and `is_queued` flag, sets `base->running`, invokes the callback, and handles the `HRTIMER_RESTART` return by re-enqueueing with the forward move the callback requested. Tracepoints `hrtimer_expire_entry` and `hrtimer_expire_exit` bracket the callback; their representation is owned by [Chapter 28, Tracing and observability](28-tracing-and-observability.md).

After the queues are drained, `hrtimer_interrupt()` recomputes the next expiry with `hrtimer_update_next_event()` at line 647, stores it in `expires_next`, unlocks, and calls `tick_program_event()` to reprogram the device. With `CONFIG_HRTIMER_REARM_DEFERRED` enabled by `kernel/time/Kconfig:54`, the clockevent reprogram can be deferred to the return path. `hrtimer_interrupt_rearm()` caches the expiry and sets `TIF_HRTIMER_REARM` so `__hrtimer_rearm_deferred()` at `kernel/time/hrtimer.c:2185` performs the reprogram without taking the base lock inside the interrupt. If reprogramming fails because the next event is already in the past, the function retries up to three times, then declares a hang, increments `nr_hangs`, and schedules the next event at least 100 ms out so the CPU can make progress. The `max_hang_time` field records the worst observed duration. This retry logic is what prevents a slow callback or a virtual machine being descheduled from turning into an infinite interrupt loop.

Soft-mode timers take a different exit. `hrtimer_run_softirq()` at `kernel/time/hrtimer.c:2143` runs the soft bases with `HRTIMER_ACTIVE_SOFT` from `HRTIMER_SOFTIRQ` context, using the same `__hrtimer_run_queues()` engine. The separation is visible in `hrtimer_interrupt()`: the hard path raises the softirq but never executes soft callbacks itself.

In low-resolution mode there is no high-resolution interrupt. `hrtimer_run_queues()` at `kernel/time/hrtimer.c:2291` is called from `run_local_timers()` once per tick, expires whatever is due with the same `__hrtimer_run_queues()` engine, and programs the next event at tick granularity. The same timer object therefore behaves correctly in both modes; only the mechanism that calls the expiry engine changes.

### 11.3.8 The timer-expiry path

The second required diagram shows the complete low-resolution timer-wheel expiry path, from the tick interrupt to the callback, and the point at which high-resolution hrtimers diverge from it.

```mermaid
flowchart TD
    A["Clockevent interrupt: tick_handle_periodic() or tick_nohz_handler()"] --> B["update_process_times()"]
    B --> C["do_timer() -> jiffies_64++"]
    B --> D["update_wall_time() -> timekeeping_advance()"]
    B --> E["run_local_timers()"]
    E --> F["hrtimer_run_queues(): expire hrtimers at tick granularity"]
    E --> G{"jiffies >= base->next_expiry?"}
    G -->|"no"| Z["Return to interrupted context"]
    G -->|"yes"| H["raise_timer_softirq(TIMER_SOFTIRQ)"]
    H --> I["irq_exit_rcu() -> invoke_softirq() -> handle_softirqs()"]
    I --> J["run_timer_softirq()"]
    J --> K["run_timer_base(BASE_LOCAL)"]
    J --> L["run_timer_base(BASE_GLOBAL) and BASE_DEF if NO_HZ_COMMON"]
    K --> M["__run_timer_base(): lock base->lock"]
    L --> M
    M --> N["__run_timers(): while jiffies >= base->clk and next_expiry"]
    N --> O["collect_expired_timers(base, heads)"]
    O --> P["expire_timers(base, head)"]
    P --> Q["timer->function(timer) callback"]
    Q --> R{"callback rearms?"}
    R -->|"yes"| S["mod_timer() -> internal_add_timer() -> calc_wheel_index()"]
    S --> O
    R -->|"no"| Z
    N --> T["forward_timer_base(): catch up after idle"]
    T --> O
    F -.->|"high-resolution active"| U["hrtimer_interrupt() -> __hrtimer_run_queues(HARD)"]
    U --> V["tick_program_event(next expiry)"]
```

The diagram makes two points explicit. First, the timer wheel does not run in the interrupt handler; `run_local_timers()` only raises the softirq, and the actual bucket walk happens later in softirq context. Second, the hrtimer path and the wheel path share the same originating tick when high-resolution mode is off, but diverge completely when it is on: hrtimers are then driven directly by the clockevent interrupt, while the wheel still waits for the softirq. That is why a millisecond hrtimer can be more precise than a jiffy timer on the same machine.

### 11.3.9 Enqueueing and forwarding a classic timer

`mod_timer()` at `kernel/time/timer.c:1194` is the central enqueue routine, used both by callers and by callbacks that restart themselves. It locks the timer's base with `lock_timer_base()`, forwards the base if necessary, detaches the timer from any old bucket with `detach_if_pending()`, and calls `internal_add_timer()` at line 640. `add_timer()` at line 1246 is the variant for a timer that has never been queued; `add_timer_on()` at line 1300 targets a specific CPU. `timer_delete_sync()` is the cancellation path that waits for a running callback.

`internal_add_timer()` is short: it calls `calc_wheel_index()` at line 542 to map the jiffies expiry and the current `base->clk` to a bucket index, then `enqueue_timer()` at line 613 to place the timer on the bucket list and set the corresponding bit in `pending_map`. The bitmap lets `collect_expired_timers()` test a whole level for pending work quickly. `get_next_timer_interrupt()` at line 2292 walks the wheel to find the earliest expiry, and its result is what the nohz code compares against the next hrtimer when it decides whether the tick can be stopped.

Forwarding is the subtle part. When a CPU has been idle with its tick stopped, `base->clk` is behind `jiffies`. `forward_timer_base()` at `kernel/time/timer.c:972` advances `clk` by the elapsed amount and recomputes `next_expiry`. Without this step a timer enqueued after wakeup would land in a bucket that has already been passed and would not fire until the wheel wrapped. The same forwarding happens before expiry in `__run_timers()`, which is why the expiry loop in the diagram includes it.

### 11.3.10 Running expired classic timers

`run_timer_softirq()` at `kernel/time/timer.c:2402` is registered for `TIMER_SOFTIRQ` by `timers_init()` at line 2578. It calls `run_timer_base()` at line 2392 for `BASE_LOCAL`, and under `CONFIG_NO_HZ_COMMON` also for `BASE_GLOBAL` and `BASE_DEF`, then invokes `tmigr_handle_remote()` if timer migration is active. Each call reaches `__run_timer_base()` at line 2379, which takes the base lock and calls `__run_timers()` at line 2345.

`__run_timers()` is a loop over `base->clk` while `jiffies` has not passed `base->next_expiry`. On each iteration it calls `collect_expired_timers()` at line 1808 to gather the non-empty buckets into a local `heads` array, increments `clk`, calls `timer_recalc_next_expiry()` at line 1858, and then invokes `expire_timers()` at line 1767 for each collected level. `expire_timers()` walks each `hlist_head`, detaches every entry, releases the base lock while calling `timer->function(timer)`, and reacquires it. Releasing the lock around the callback is important: it permits a callback to arm another timer on the same base without deadlocking.

The `running_timer` field is set while a callback executes and is used by cancellation to detect that it must wait. The `next_expiry_recalc` flag records that the cached hint is stale and must be recomputed; `timers_pending` is only reliable when that flag is clear. These details are why `run_local_timers()` reads `next_expiry` with `READ_ONCE()` — it can be written by a remote CPU under the lock, and the worst outcome of a stale read is one superfluous softirq or a one-jiffy delay. The memory-model rules behind that choice are owned by [Chapter 12, Synchronization](12-synchronization.md).

The three bases are not merely three lists. `BASE_LOCAL` holds pinned timers, which are never considered for migration. `BASE_GLOBAL` holds ordinary timers that may be moved to another CPU when the local CPU is idle, and `BASE_DEF` holds deferrable timers whose expiry must not wake an idle CPU at all. Timer migration is implemented in `kernel/time/timer_migration.c` and gated by a static key that is enabled only when `CONFIG_NO_HZ_COMMON` is active and the `timer_migration` sysctl permits it. When a CPU goes idle, its global timers can be handed to a designated migrator so that the wheel does not need to be serviced on every wakeup; `tmigr_handle_remote()` at `kernel/time/timer.c:2410` is called from `run_timer_softirq()` to process timers that were migrated in from other CPUs. The `tmigr_requires_handle_remote()` check in `run_local_timers()` raises the softirq when such work is pending even if no local timer is due.

Deferrable timers deserve a separate note because they are often confused with pinned ones. A deferrable timer is enqueued into `BASE_DEF`, and `get_next_timer_interrupt()` deliberately ignores that base when computing how long an idle CPU may sleep. The timer still fires — it simply waits until the CPU wakes for some other reason. This is the opposite of a pinned timer, which forces expiry on a particular CPU and may require an IPI to get there. Drivers use deferrable timers for housekeeping such as periodic statistics collection, where a delayed wakeup is harmless and the power saving is valuable. Mixing the two flags produces surprising behavior: a deferrable pinned timer is pinned to its CPU but still does not wake it.

### 11.3.11 Tickless idle

The `CONFIG_NO_HZ` compatibility switch is `=y` explicit at `arch/x86/configs/x86_64_defconfig:5`. The timer-tick choice at `kernel/time/Kconfig:104` defaults to idle mode, so the idle option at `kernel/time/Kconfig:116` is selected and the full-dynticks option at `kernel/time/Kconfig:126` is **not set** in the reference build.

The idle path begins when the idle task calls `tick_nohz_idle_enter()` at `kernel/time/tick-sched.c:1214`. It records `idle_entrytime`, sets `TS_FLAG_INIDLE`, and calls `tick_nohz_clock_sleep()` at line 1195 to notify the scheduler clock of idle entry. The decision to stop the tick is based on `tick_nohz_next_event()` at line 841, which compares the next hrtimer expiry, the next timer-wheel expiry from `get_next_timer_interrupt()`, and any tick dependency recorded in `tick_dep_mask`. If no event is imminent, `tick_nohz_idle_stop_tick()` at line 1154 switches the clockevent device to one-shot and programs it for the next event, or to `CLOCK_EVT_STATE_ONESHOT_STOPPED` when there is no event at all. The expected sleep length is published by `tick_nohz_get_sleep_length()` at line 1306, which the cpuidle governor uses to choose a C-state.

When an interrupt arrives, `tick_nohz_irq_exit()` at `kernel/time/tick-sched.c:1250` checks whether the tick must be restarted. An ordinary interrupt that does not schedule a new wakeup source leaves the tick stopped; an interrupt that queues work earlier than the programmed event causes `tick_nohz_restart_sched_tick()` at line 1037 to rearm it. Finally `tick_nohz_idle_exit()` at line 1401 clears `TS_FLAG_INIDLE`, calls `tick_nohz_clock_wakeup()` at line 1201 to notify the scheduler clock, and then calls `tick_nohz_dyntick_stop()` at line 1354 and `tick_nohz_idle_update_tick()` at line 1377 to account the idle period and restore the normal tick if the CPU was the timekeeper or is otherwise needed.

The accounting on exit is where the clocksource and clockevent roles separate most visibly. The clockevent device tells the kernel *when* it woke up; the clocksource is read to determine *how much time* actually passed. In 7.4 `tick_nohz_dyntick_stop()` forwards that information to `kcpustat_dyntick_stop()` at `kernel/sched/cputime.c:470`, which updates `CPUTIME_IDLE` and `CPUTIME_IOWAIT` in `struct kernel_cpustat` under an `idle_sleeptime_seq` seqlock. `kcpustat_irq_enter()` at `kernel/sched/cputime.c:519` closes the idle interval when an interrupt arrives, and `kcpustat_field_dyntick()` at line 544 adds any in-progress elapsed time for readers. Getting this wrong would make `CLOCK_MONOTONIC` jump whenever the CPU slept, which is precisely what the design avoids.

### 11.3.12 Full dynticks and tick dependencies

Full dynticks extends tickless operation to running CPUs. `tick_nohz_full_setup()` at `kernel/time/tick-sched.c:636` records the set of CPUs in `tick_nohz_full_mask` and sets `tick_nohz_full_running`. The Kconfig option requires `CONFIG_SMP` and several tracking dependencies, which is why it is not enabled in the reference build.

A CPU running full dynticks still needs the tick when something depends on it. `tick_dep_mask` in `struct tick_sched` is an atomic bitmask of such reasons; `tick_nohz_full_update_tick()` at line 1069 examines it and either stops or restarts the tick. `tick_nohz_full_kick_cpu()` at line 442 sends an IPI to force a dependent CPU to re-evaluate its tick. At least one housekeeping CPU must keep the periodic tick for timekeeping and POSIX CPU timers; the boot-CPU handoff described in section 11.3.3 exists for that reason.

For this book, the important consequence is conceptual rather than configurational: the tick is not an immutable property of a CPU but a service that can be suspended and restored, and the hrtimer that emulates it is an ordinary hrtimer subject to the same expiry engine described in section 11.3.7. Reader-facing scheduler effects of a stopped tick belong to [Chapter 05, Scheduling](05-scheduling.md).

### 11.3.13 POSIX clocks and timers

The `clock_*` syscalls are dispatched through `struct k_clock`. `clockid_to_kclock()` at `kernel/time/posix-timers.c:1554` maps the clock id to one of the static tables — `clock_realtime`, `clock_monotonic`, `clock_monotonic_raw`, `clock_realtime_coarse`, `clock_monotonic_coarse`, `clock_tai`, or `clock_boottime` — or to a dynamic clock for CPU timers. Each table supplies `clock_get_timespec` and `clock_get_ktime` separately, so a namespaced process gets an offset view from the former while internal users get the host view from the latter.

`timer_create()` at `kernel/time/posix-timers.c:574` allocates a `struct k_itimer`, selects the clock's method table, calls its `timer_create` method, and returns an id through `posix_timer_add()` at line 157. `timer_settime()` at line 961 calls `common_timer_set()` at `kernel/time/posix-timers.c` to arm the embedded hrtimer, set the interval, and compute the overrun count. `timer_gettime()` at line 744 reports the remaining time and interval through `common_timer_get()`, and `timer_delete()` at line 1066 removes the timer and frees it after the RCU grace period. `timer_getoverrun()` at line 792 reports how many expiries were coalesced while signals were pending.

When a POSIX timer expires, `posix_timer_queue_signal()` at `kernel/time/posix-timers.c` queues the configured signal to the target process or thread. CPU timers are handled separately: `run_posix_cpu_timers()` in `kernel/time/posix-cpu-timers.c` is called from `update_process_times()` and expires timers based on consumed CPU time rather than wall time. The syscall entry and signal-delivery machinery are owned by [Chapter 06, System calls and entry](06-system-calls-and-entry.md) and [Chapter 07, Signals](07-signals.md); this chapter stops at the point where the timer calls the signal helper.

`CONFIG_POSIX_TIMERS` is `default y` at `init/Kconfig:1610-1612` and is absent as an explicit defconfig line, so it is enabled in the reference build. The config gates the syscall implementations and the `CONFIG_POSIX_TIMERS` branch inside `update_process_times()`; the hrtimer engine itself is always present.

### 11.3.14 Time namespaces

Time namespaces were added to let containers observe shifted monotonic and boottime clocks while sharing the host kernel's timekeeper. The offsets are stored in `struct timens_offsets` inside `struct time_namespace`, and they are applied at two boundaries. For syscall paths, `do_timens_ktime_to_host()` at `kernel/time/namespace.c:25` converts a namespace-relative value into a host value before the kernel uses it. For fast userspace reads, `timens_setup_vdso_clock_data()` at `kernel/time/namespace_vdso.c:55` writes the offsets into the per-namespace vDSO data, so `clock_gettime()` can be satisfied entirely in userspace.

`clone_time_ns()` at `kernel/time/namespace.c:81` creates a new namespace and copies the parent's offsets. `copy_time_ns()` at `kernel/time/namespace.c:134` is the generic namespace-copy entry and honors `CLONE_NEWTIME` by creating a fresh `timens_for_children` value rather than immediately switching the calling task. `timens_commit()` at `kernel/time/namespace_vdso.c:139` installs a namespace on a task, and `timens_on_fork()` at `kernel/time/namespace.c:213` propagates it to children. Offsets may be written through `/proc/self/time_offsets` by `proc_timens_set_offset()` at `kernel/time/namespace.c:266`, but only while `frozen_offsets` is false.

`CONFIG_TIME_NS` is `default y` at `init/Kconfig:1225-1227`. It depends on `GENERIC_GETTIMEOFDAY`, defined at `lib/vdso/Kconfig:6` and selected by x86 at `arch/x86/Kconfig:183`. It is absent as an explicit defconfig line but enabled in the reference build. The symbol is `CONFIG_TIME_NS`, not a pluralized variant; using the wrong name would misdescribe the build. The generic namespace object model, including `ns_common`, `ucounts`, and the setns/clone rules, is owned by [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md); this chapter only describes the time-specific offsets and their vDSO publication.

### 11.3.15 The jiffies fallback and system suspend

Every time subsystem needs a clocksource that is guaranteed to exist before any driver has probed. In 7.4 that role is filled by the jiffies clocksource in `kernel/time/jiffies.c`. Its registration goes through `__clocksource_register()` at line 69 inside `clocksource_default_clock()` at line 66, which is the one legitimate use of that restricted helper: the header comment reserves it for the default clocksource. A refined variant with a wider mask is registered at line 99 inside `register_refined_jiffies()` at line 76. Because it is derived from `jiffies_64`, which advances only when `do_timer()` runs, the fallback has coarse granularity and a low rating. It is always present, so `clocksource_find_best()` has something to return during early boot, but it is displaced as soon as a real counter is registered with a higher rating. The boot sequence described in section 11.3.1 is therefore not a race against an empty list; it is a replacement of a deliberately poor source with a better one.

System suspend exercises the same machinery in reverse. `clocksource_suspend()` at `kernel/time/clocksource.c:968` and `clockevents_suspend()` at `kernel/time/clockevents.c:655` walk their respective lists and call each device's `suspend` callback so that hardware can be quiesced. On resume, `clocksource_resume()` at `kernel/time/clocksource.c:980` and `clockevents_resume()` at `kernel/time/clockevents.c:667` restore them, and `timekeeping_resume()` at `kernel/time/timekeeping.c:2198` reads the clocksource again to determine how much time passed while the system was asleep. `CLOCK_SOURCE_SUSPEND_NONSTOP` marks a source that kept running through suspend, which changes how that delta is applied. A clockevent device marked `CLOCK_EVT_FEAT_C3STOP` cannot be trusted across a deep idle state, which is why the broadcast path in section 11.3.5 exists. These paths are rarely exercised on a workstation but are central to embedded and virtualized deployments, where suspend and deep idle are routine rather than exceptional.

## 11.4 Interactions with other subsystems

### 11.4.1 What this chapter consumes

The clockevent interrupt is an ordinary device interrupt until its handler is reached. Vector allocation, the IDT gate, `handle_fasteoi_irq()`, and `irq_exit_rcu()` are all described in [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md). The timer wheel's softirq is one of the softirqs dispatched by `handle_softirqs()` there, and the choice to run it in softirq rather than hardirq context is inherited from that chapter's deferral model.

The vDSO is consumed from [Chapter 06, System calls and entry](06-system-calls-and-entry.md). The timekeeper fields `tkr_mono`, `tkr_raw`, `wall_to_monotonic`, and the offsets are the data the vDSO copies; the mechanism that maps and updates the page is not repeated here. Time namespaces add another layer of data through `find_timens_vvar_page()`, again without re-describing the vDSO.

### 11.4.2 What this chapter produces

The canonical names produced here are used throughout the book. [Chapter 05, Scheduling](05-scheduling.md) refers to `update_process_times()`, `sched_tick()`, and the hrtimer used for scheduling bandwidth. [Chapter 12, Synchronization](12-synchronization.md) uses the timekeeper's seqlock read as an example of a lockless protocol and owns the rules that make it valid. [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md) uses `ktime_get()` and the timer wheel for writeback delays and I/O timeouts. [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md) consumes `struct time_namespace` as one member of the namespace family.

### 11.4.3 Boundaries that are easy to cross by mistake

Three boundaries are worth stating explicitly. First, this chapter does not describe how a syscall enters the kernel or how a signal is delivered to userspace; it stops at the timer or clock helper that those paths call. Second, it does not restate the memory-model rules that make seqlock reads and `READ_ONCE()` on `next_expiry` correct; those rules are owned in [Chapter 12, Synchronization](12-synchronization.md). Third, it does not describe block-I/O timing or writeback heuristics; those use the timers described here but are owned by [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md).

A fourth boundary is internal to the time subsystem. The generic clocksource and clockevent layers described here are architecture-independent; the drivers that instantiate them in `arch/x86/kernel/tsc.c` and the local APIC timer code are architecture-specific and are referenced only where a name is needed. This book is x86-64 only, and the source anchors reflect that.

### 11.4.4 A worked example: a relative hrtimer sleep

A thread calls `clock_nanosleep()` with a relative one-millisecond request on `CLOCK_MONOTONIC`. The syscall layer converts the request to a `struct hrtimer_sleeper` and calls `hrtimer_sleeper_start_expires()` at `kernel/time/hrtimer.c:2348`, which is a thin wrapper over `hrtimer_start_range_ns()`. `__hrtimer_start_range_ns()` converts the relative time to an absolute expiry on the monotonic base, sets `is_rel`, and enqueues through `enqueue_hrtimer()`. Because the new timer is earlier than the current `expires_next`, `hrtimer_reprogram()` programs the clockevent device to interrupt in one millisecond.

At that moment the clockevent handler calls `hrtimer_interrupt()`. It reads the clocksource through `hrtimer_update_base()`, runs the hard queues, reaches the sleeper's timer through `__run_hrtimer()`, and invokes the callback. The callback sets a flag on the sleeper and returns `HRTIMER_NORESTART`; the task waiting in `do_nanosleep()` at `kernel/time/hrtimer.c:2432` wakes and computes the remaining time with `hrtimer_expires_remaining()`. If high-resolution mode is off, the same steps happen from `hrtimer_run_queues()` at the next tick, and the sleep may be late by up to a tick. The timer object is identical in both cases; only the mechanism that calls the expiry engine differs.

## 11.5 Configuration labels

The reference build is `arch/x86/configs/x86_64_defconfig`. A symbol absent from that file may still be enabled by a `default y` statement or a `select` in Kconfig; the state below describes the resulting reference build.

| Symbol | Definition and default state | State in reference build | Where it matters here |
| --- | --- | --- | --- |
| `CONFIG_NO_HZ` | `bool "Old Idle dynticks config"` at `kernel/time/Kconfig:191` | `=y` explicit at `arch/x86/configs/x86_64_defconfig:5` | Enables the timer-tick Kconfig choice that selects the idle mode |
| `CONFIG_HIGH_RES_TIMERS` | `bool "High Resolution Timer Support"` at `kernel/time/Kconfig:198`, selects `TICK_ONESHOT` | `=y` explicit at `arch/x86/configs/x86_64_defconfig:6` | Compiles the high-resolution switch and one-shot switch path |
| `CONFIG_NO_HZ_IDLE` | `bool` at `kernel/time/Kconfig:116`, chosen by `default NO_HZ_IDLE if NO_HZ` at `kernel/time/Kconfig:108`, selects `NO_HZ_COMMON` | Enabled by that choice default; absent as an explicit defconfig line | Tickless idle path in `kernel/time/tick-sched.c` |
| `CONFIG_NO_HZ_FULL` | `bool` at `kernel/time/Kconfig:126`, depends on `SMP`, context-tracking, and virtual-time accounting support | **Not set** — absent from `arch/x86/configs/x86_64_defconfig` and not chosen by the default | Full dynticks code is compiled out of the reference build |
| `CONFIG_NO_HZ_COMMON` | `bool` at `kernel/time/Kconfig:102`, selects `TICK_ONESHOT`, selected by `NO_HZ_IDLE` | Enabled by that select; absent as an explicit defconfig line | Three timer bases and remote timer handling |
| `CONFIG_TICK_ONESHOT` | `bool` at `kernel/time/Kconfig:99`, selected by `NO_HZ_COMMON` and `HIGH_RES_TIMERS` | Enabled by those selects; absent as an explicit defconfig line | One-shot clockevent programming and broadcast |
| `CONFIG_GENERIC_CLOCKEVENTS` | `def_bool !LEGACY_TIMER_TICK` at `kernel/time/Kconfig:20` | Enabled, because `LEGACY_TIMER_TICK` is not set; absent as an explicit defconfig line | Builds the generic clockevent layer in `kernel/time/clockevents.c` |
| `CONFIG_CLOCKSOURCE_WATCHDOG` | `bool` at `kernel/time/Kconfig:9`, `select`ed by `arch/x86/Kconfig:157` | Enabled by that select; absent as an explicit defconfig line | Builds the watchdog fields and the frequency and inter-CPU skew checks |
| `CONFIG_HRTIMER_REARM_DEFERRED` | `def_bool y` at `kernel/time/Kconfig:54`, depends on `GENERIC_ENTRY`, `HAVE_GENERIC_TIF_BITS`, `HIGH_RES_TIMERS`, and `SCHED_HRTICK` | Enabled by that default; absent as an explicit defconfig line | **Since 7.4:** defers high-resolution clockevent reprogramming to the return path |
| `CONFIG_POSIX_TIMERS` | `bool "Posix Clocks & timers" if EXPERT`, `default y` at `init/Kconfig:1610-1612` | Enabled by the default; absent as an explicit defconfig line | Builds the POSIX clock and timer syscalls and the CPU-timer call in the tick |
| `CONFIG_TIME_NS` | `bool "TIME namespace"`, `default y` at `init/Kconfig:1225-1227`, `depends on GENERIC_GETTIMEOFDAY` | Enabled by the default; x86 selects `GENERIC_GETTIMEOFDAY` at `arch/x86/Kconfig:183`; absent as an explicit defconfig line | Builds the time-namespace offset and vDSO handling |
| `CONFIG_GENERIC_GETTIMEOFDAY` | `bool` at `lib/vdso/Kconfig:6`, `select`ed by x86 at `arch/x86/Kconfig:183` | Enabled by that select; absent as an explicit defconfig line | Dependency for time namespaces and the generic vDSO clock path |
| `CONFIG_ARCH_CLOCKSOURCE_INIT` | `bool` at `kernel/time/Kconfig:13`, `select`ed by x86 at `arch/x86/Kconfig:66` | Enabled by that select; absent as an explicit defconfig line | Invokes the x86 clocksource initialization hook at registration time |
| `CONFIG_LOCKDEP` | `bool` at `lib/Kconfig.debug:1580`, requires `DEBUG_KERNEL` and `LOCK_DEBUGGING_SUPPORT`, enabled only through debug options that are not in the defconfig | **Not set** — absent as an explicit defconfig line and not selected | The `lockdep_map` field of the timer list is compiled out |
| `CONFIG_PREEMPT_RT` | `bool` in `kernel/Kconfig.preempt`, absent from `arch/x86/configs/x86_64_defconfig` | **Not set** — disabled in the reference build | The `expiry_lock`, `timer_waiters`, and `softirq_expiry_lock` fields are compiled out |

The distinction between `CONFIG_NO_HZ` and `CONFIG_NO_HZ_IDLE` is a frequent source of error. The former is the legacy compatibility switch and is set explicitly in the defconfig; the latter is the actual mode chosen by the choice default under it. Claiming that full dynticks is active because `CONFIG_NO_HZ` is set would be wrong: the choice has exactly one selected option, and the default picks idle mode. Likewise, `CONFIG_POSIX_TIMERS` and `CONFIG_TIME_NS` are enabled even though neither appears as a defconfig line, because Kconfig supplies `default y` for both.

There is no `CONFIG_HRTIMER` symbol in this tree. High-resolution timers are gated by `CONFIG_HIGH_RES_TIMERS`, and the timer wheel and hrtimer core are always built. There is also no `CONFIG_TIME_NAMESPACES` symbol; the correct name is `CONFIG_TIME_NS`, as used above.

## 11.6 Further reading

These documents are part of the kernel source tree and describe adjacent contracts. They are starting points rather than substitutes for the source files cited above; the code remains authoritative where a document lags a change.

- `Documentation/timers/hrtimers.rst` — the hrtimer design, including clock bases, modes, migration, and the distinction between hard and soft expiry.
- `Documentation/timers/highres.rst` — how one-shot clockevent devices and high-resolution timers replace the periodic tick.
- `Documentation/timers/no_hz.rst` — the idle and full dynticks modes, their dependencies, and the tick dependency model.
- `Documentation/timers/timekeeping.rst` — the timekeeper, NTP discipline, and the relationship between clocksource and wall time.
- `Documentation/core-api/timekeeping.rst` — the kernel-relative time accessors and their correctness guarantees.

A final orientation note for readers moving between the source and this chapter. The generic time layer is spread across a small number of files that are worth reading in this order: `kernel/time/clocksource.c` for clocksource registration, selection, and the watchdog; `kernel/time/clockevents.c` and `kernel/time/tick-common.c` for clockevent registration and tick setup; `kernel/time/timekeeping.c` for the timekeeper and NTP loop; `kernel/time/hrtimer.c` for the high-resolution engine; `kernel/time/timer.c` for the wheel; `kernel/time/tick-sched.c` for the nohz state machine; `kernel/time/posix-timers.c` for the POSIX layer; and `kernel/time/namespace.c` for time namespaces. The x86-specific drivers in `arch/x86/kernel/tsc.c` and the local APIC timer code are short and can be read last, once the generic contracts they satisfy are clear.

The most useful debugging entry points are `/sys/devices/system/clocksource/clocksource0/current_clocksource`, which shows the result of the selection path in section 11.3.1, and `/proc/timer_list`, which dumps the hrtimer queues and timer-wheel buckets. When a timer appears to fire late, the sequence that usually localizes the problem is to check which clocksource is active, whether high-resolution mode is enabled, whether the CPU was idle with its tick stopped, and whether the timer was armed in jiffies or nanoseconds. Each of those four questions maps directly to one of the selection and control-flow paths described in this chapter.
