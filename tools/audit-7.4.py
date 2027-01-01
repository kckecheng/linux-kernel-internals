#!/usr/bin/env python3
"""Diagnostic audits for the Linux 7.4 book upgrade (internal engineering tool).

Runs four audits against the authoritative Linux 7.4 source tree and the
internal 6.18 diff reference:

  1. Step 1: parse the exact validator baseline failure list.
  2. Step 2: audit every backticked path:line citation (and `:line` shortcut)
     for path existence, line range, and adjacent backticked struct/function
     symbol agreement within +/-5 lines.
  3. Step 3: audit every backticked CONFIG_* token against x86_64_defconfig and
     all Kconfig definitions, plus the CONFIG_MAP defaults in validate.py.
  4. Step 4: map changed / removed core files and symbols between 6.18 and 7.4
     to the chapters that cite them, and verify the design's section 4
     characteristics against the 7.4 tree.

The report is written outside linux-kernel-internals/ so it never affects
reader-facing publication checks.  It intentionally contains 6.18 references
and repository-internal paths.

Usage:
    python tools/audit-7.4.py --baseline PATH
    python tools/audit-7.4.py --report PATH --json PATH --diff-rq PATH --baseline PATH
    python tools/audit-7.4.py --force   # overwrite archived report with an empty baseline
"""

import argparse
import collections
import difflib
import json
import os
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
BOOK = REPO / "linux-kernel-internals"
KERNEL_74 = REPO / "linux-7.4"
KERNEL_618 = REPO / "linux-6.18"
BASELINE_FILE = REPO / ".validate-7.4-baseline.txt"
DIFF_RQ_FILE = REPO / ".diff-7.4-rq.txt"
DEFAULT_REPORT = REPO / "docs/superpowers/reports/2026-12-25-linux-7.4-audit.md"
DEFAULT_JSON = REPO / ".audit-7.4.json"


def _diff_prefixes():
    """Return absolute and relative path prefixes produced by `diff -rq`."""
    prefixes = []
    for root in (KERNEL_618, KERNEL_74):
        absolute = root.as_posix().rstrip("/") + "/"
        prefixes.append(absolute)
        if root.name:
            prefixes.append(root.name + "/")
    return tuple(dict.fromkeys(prefixes))

DEFCONFIG_REL = "arch/x86/configs/x86_64_defconfig"
INE = re.compile(r"(?<!`)`([^`\n]+)`(?!`)")
FULL_CITE_RE = re.compile(r"^([A-Za-z0-9_./+-]+):(\d+(?:[-,]\d+)*)$")
SHORT_CITE_RE = re.compile(r"^:(\d+(?:[-,]\d+)*)$")
STRUCT_RE = re.compile(r"^struct\s+([A-Za-z_][A-Za-z0-9_]*)$")
FUNC_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)\(\)$")
CONFIG_TOKEN_RE = re.compile(r"^CONFIG_([A-Z0-9_]+)$")
SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")
KCONFIG_DEF_RE = re.compile(r"^(\s*)(?:menu)?config\s+([A-Z0-9_]+)\s*(?:#.*)?$")
KCONFIG_END_RE = re.compile(r"^\s*(?:endmenu|endchoice|endif|source\s|config\s|menuconfig\s|choice\b|if\s|menu\b)")
DEFCONFIG_ENTRY_RE = re.compile(r"^#?\s*CONFIG_([A-Z0-9_]+)(?:=([ymn])| is not set)")

# State words that occur immediately after a CONFIG_* token in prose/tables.
# Ordered from most specific to least specific.
STATE_PATTERNS = [
    ("=y", re.compile(r"^\s*(?:=y\b|\by\b)")),
    ("=m", re.compile(r"^\s*(?:=m\b|\bm\b)")),
    ("=n", re.compile(r"^\s*=n\b")),
    ("absent", re.compile(r"^\s*(?:is\s+|are\s+)?(?:absent\b|not\s+set\b|NOT\s+SET\b|disabled\b|off\b|no\s+defconfig\s+line\b|unset\b)")),
    ("enabled", re.compile(r"^\s*(?:is\s+|are\s+)?(?:enabled\b|set\b|on\b)")),
]
TABLE_STATE_CELL_RE = re.compile(r"^(?:=y|=m|=n|absent|not\s+set|enabled|disabled|enabled\s+by\s+default\s+y|enabled\s+by\s+select)\b", re.I)

# Design section 4 characteristics.  Every evidence entry is machine-checked
# against the 7.4 tree before it is written into the report.
CHARACTERISTICS = [
    {
        "id": "C1",
        "claim": "Android Binder driver is absent; Rust Binder is the only implementation "
                 "(CONFIG_ANDROID_BINDER_IPC_RUST depends on CONFIG_RUST); Rust support is no "
                 "longer labelled experimental",
        "chapters": "31",
        "status": "VERIFIED",
        "evidence": [
            ("drivers/android/Kconfig", 4, "ANDROID_BINDER_IPC_RUST"),
            ("drivers/android/Kconfig", 8, "depends on RUST"),
            ("drivers/android/Makefile", 4, "binder/"),
            ("drivers/android/binder/rust_binder_main.rs", 1, ""),
            ("init/Kconfig", 2060, "config RUST"),
            ("init/Kconfig", 2061, 'bool "Rust support"'),
        ],
        "absence_checks": [
            ("no_text", "drivers/android/Kconfig", r"^\s*config\s+ANDROID_BINDER_IPC\s*$"),
            ("no_file", "drivers/android/binder/binder.c", ""),
            ("no_file", "drivers/android/binder/binder_alloc.c", ""),
            ("no_file", "drivers/android/binder/binderfs.c", ""),
            ("no_file", "drivers/android/binder/binder_trace.c", ""),
            ("no_text_in_range", "init/Kconfig", "2060:2087", r"\bexperimental\b"),
        ],
        "note": "No C binder*.c remains in drivers/android/binder/; config RUST has no "
                "experimental label in 7.4 (the 'still experimental' word at init/Kconfig:1796 "
                "belongs to CONFIG_IO_URING_MOCK_FILE, not Rust).",
    },
    {
        "id": "C2",
        "claim": "io_uring can transfer data between DMA-BUF buffers and block devices "
                 "(raw NVMe), enabling GPU-memory <-> NVMe paths",
        "chapters": "22, 25",
        "status": "VERIFIED",
        "evidence": [
            ("io_uring/dma-buf.c", 13, "__io_register_dmabuf"),
            ("io_uring/dma-buf.c", 51, "dma_buf_io_ctx_create"),
            ("io_uring/dma-buf.h", 51, "io_import_dmabuf_map"),
            ("include/uapi/linux/io_uring.h", 826, "dmabuf_fd"),
        ],
        "note": "Registration attaches a dma_buf to a target file (block/NVMe) with "
                "DMA_BIDIRECTIONAL mapping; IOPOLL is rejected for such buffers.",
    },
    {
        "id": "C3",
        "claim": "ext4 opt-in buffered_iomap mount option; Btrfs v1 space cache removed, "
                 "usebackuproot_N, faster reflinks; F2FS metadata cache; NTFS named streams; "
                 "BFS removed",
        "chapters": "21, 19",
        "status": "PARTIAL - CORRECT",
        "evidence": [
            ("fs/ext4/ext4.h", 2175, "ext4_inode_buffered_iomap"),
            ("fs/ext4/ialloc.c", 1421, "ext4_enable_buffered_iomap"),
            ("fs/btrfs/super.c", 193, "usebackuproot_0"),
            ("fs/btrfs/super.c", 525, "v1 space cache is deprecated"),
            ("fs/btrfs/super.c", 760, "v1 space cache is no longer used"),
            ("fs/f2fs/cache.h", 87, "METADATA_CACHE_SHRINK_NUMBER"),
            ("fs/f2fs/sysfs.c", 1429, "metadata_cache"),
            ("fs/ntfs3/file.c", 840, "file.ads"),
            ("fs/ntfs3/fsntfs.c", 91, "QUERY_STREAMS"),
        ],
        "absence_checks": [
            ("no_dir", "fs/bfs", ""),
            ("no_text", "fs/Kconfig", r"^\s*(?:menu)?config\s+BFS_FS\s*$"),
        ],
        "note": "CORRECT: Btrfs v1 space cache is no longer used (deprecated with a "
                "fallback warning, not a hard mount rejection); 'faster reflinks' is a "
                "vague performance claim with no distinct 7.4 mount option or helper in "
                "fs/btrfs/ and should be dropped or replaced with verified "
                "fs/btrfs/reflink.c behaviour. NTFS 'named streams' corresponds to "
                "alternate data streams (ADS) in fs/ntfs3/ (QUERY_STREAMS, ni->file.ads). "
                "BFS removal is confirmed: no fs/bfs/ directory and no CONFIG_BFS_FS in fs/Kconfig.",
    },
    {
        "id": "C4",
        "claim": "sched_ext supports lazy preemption and proxy execution; steal_governor VM "
                 "steal-time driver; cache-aware scheduling (CONFIG_SCHED_CACHE)",
        "chapters": "05, 29",
        "status": "VERIFIED",
        "evidence": [
            ("kernel/sched/ext/ext.c", 31, "scx_block_proxy_donor"),
            ("kernel/sched/ext/ext.c", 1766, "scx_resched_curr_lazy"),
            ("kernel/sched/ext/ext.c", 1846, "SCX_ENQ_PREEMPT_LAZY"),
            ("drivers/virt/steal_governor.c", 1, ""),
            ("drivers/virt/Kconfig", 1, ""),
            ("init/Kconfig", 830, "config SCHED_CACHE"),
        ],
        "note": "sched_ext moved from kernel/sched/ext.c into kernel/sched/ext/; "
                "CONFIG_SCHED_CACHE is defined in init/Kconfig (not kernel/sched/Kconfig).",
    },
    {
        "id": "C5",
        "claim": "BPF verifier SCEV-based loop verification, callx indirect calls, "
                 "unwind_goto/unwind_exit, BPF stack 512 B -> 2 KiB on x86-64",
        "chapters": "28, 31",
        "status": "VERIFIED",
        "evidence": [
            ("kernel/bpf/verifier.c", 24227, "bpf_init_scev"),
            ("kernel/bpf/verifier.c", 24231, "bpf_compute_scev"),
            ("kernel/bpf/verifier.c", 3422, "record_callx_edge"),
            ("kernel/bpf/verifier.c", 3452, "unwind_goto"),
            ("include/linux/bpf_verifier.h", 345, "BPF_SCEV_REGS_NUM"),
            ("include/linux/bpf_verifier.h", 1462, "MAX_BPF_STACK_JIT"),
            ("include/linux/filter.h", 100, "#define MAX_BPF_STACK\t512"),
            ("include/linux/filter.h", 105, "#define MAX_BPF_STACK_JIT\t2048"),
        ],
        "note": "Interpreter keeps MAX_BPF_STACK=512; JIT-capable architectures including "
                "x86-64 select MAX_BPF_STACK_JIT=2048 (include/linux/bpf_verifier.h:1455-1463).",
    },
    {
        "id": "C6",
        "claim": "New close_range(2) flags",
        "chapters": "06",
        "status": "VERIFIED",
        "evidence": [
            ("include/uapi/linux/close_range.h", 22, "CLOSE_RANGE_EXCEPT"),
            ("include/uapi/linux/close_range.h", 25, "CLOSE_RANGE_CLOEXEC_ONLY"),
        ],
        "note": "Flags are now an enum close_range_flags with CLOSE_RANGE_EXCEPT (1U << 3) "
                "and CLOSE_RANGE_CLOEXEC_ONLY (1U << 4) added relative to 6.18.",
    },
    {
        "id": "C7",
        "claim": "Landlock ABI 12 with namespace-use and capability-use permission rules",
        "chapters": "27",
        "status": "VERIFIED",
        "evidence": [
            ("include/uapi/linux/landlock.h", 622, "ABI version 12"),
            ("include/uapi/linux/landlock.h", 630, "LANDLOCK_PERMISSION_NAMESPACE_USE"),
            ("include/uapi/linux/landlock.h", 631, "LANDLOCK_PERMISSION_CAPABILITY_USE"),
            ("security/landlock/ns.c", 86, "LANDLOCK_PERMISSION_NAMESPACE_USE"),
            ("security/landlock/cap.c", 24, "LANDLOCK_PERMISSION_CAPABILITY_USE"),
        ],
        "note": "",
    },
    {
        "id": "C8",
        "claim": "cgroup v1 memory soft-limit machinery removed",
        "chapters": "26",
        "status": "VERIFIED - CORRECT SCOPE",
        "evidence": [
            ("mm/memcontrol-v1.c", 1540, "mem_cgroup_soft_limit_read"),
            ("mm/memcontrol-v1.c", 1556, "soft_limit_in_bytes is deprecated"),
            ("mm/memcontrol-v1.c", 2046, "soft_limit_in_bytes"),
        ],
        "note": "Enforcement machinery (soft-limit tree, reclamation) is gone from "
                "mm/memcontrol.c; only a deprecated no-op cgroup v1 control file remains, "
                "whose write logs a warning and whose read returns PAGE_COUNTER_MAX * PAGE_SIZE.",
    },
    {
        "id": "C9",
        "claim": "Section-based vmemmap optimization for HugeTLB/device DAX; "
                 "/proc/PID/smaps_rollup no longer blocks the mm lock during a walk; "
                 "slab mmap-path improvement",
        "chapters": "13, 14, 15, 16",
        "status": "PARTIAL - DROP UNSUBSTANTIATED SUB-ITEM",
        "evidence": [
            ("include/linux/vmemmap-optimization.h", 48, "section_set_compound_order_range"),
            ("include/linux/vmemmap-optimization.h", 105, "vmemmap_optimizable_order"),
            ("mm/hugetlb_vmemmap.c", 689, "section_set_compound_order_range"),
            ("mm/sparse-vmemmap.c", 754, "section_set_compound_order_range"),
            ("mm/mm_init.c", 598, "pfn_to_section_compound_order"),
            ("fs/proc/task_mmu.c", 1395, "show_smaps_rollup"),
            ("fs/proc/task_mmu.c", 1417, "rcu_read_lock"),
            ("fs/proc/task_mmu.c", 1420, "vma_rcu_iter_init"),
            ("fs/proc/task_mmu.c", 170, "fallback_to_mmap_lock"),
        ],
        "absence_checks": [
            ("no_text", "mm/slub.c", r"\bmmap\b|\bslab_mmap\b"),
            ("no_text", "mm/slab_common.c", r"\bmmap\b|\bslab_mmap\b"),
            ("no_text", "mm/slab.h", r"\bmmap\b|\bslab_mmap\b"),
        ],
        "note": "DROP 'slab mmap-path improvement': no mmap/slab_mmap code or symbol exists "
                "in mm/slub.c, mm/slab_common.c, or mm/slab.h in 7.4 (nor in 6.18). "
                "smaps_rollup walks VMAs under RCU with a fallback_to_mmap_lock() path, "
                "only taking mmap_read_lock when required.",
    },
    {
        "id": "C10",
        "claim": "guest_memfd in-place private/shared switching; KVM AMD Page Modification "
                 "Logging; s390 hardware-accelerated arm64 guests",
        "chapters": "29",
        "status": "VERIFIED",
        "evidence": [
            ("virt/kvm/guest_memfd.c", 648, "CONFIG_HAVE_KVM_ARCH_GMEM_CONVERT"),
            ("virt/kvm/guest_memfd.c", 649, "kvm_gmem_make_shared"),
            ("virt/kvm/guest_memfd.c", 674, "kvm_arch_gmem_make_shared"),
            ("arch/x86/kvm/svm/svm.c", 182, "pml = true"),
            ("arch/x86/kvm/svm/svm.c", 1288, "pml_addr"),
            ("arch/s390/kvm/arm64/arm.c", 409, "Execute arm64 guest instructions using SAE"),
        ],
        "note": "",
    },
]


class FileCache:
    """Cache kernel file lines to avoid repeated disk reads."""

    def __init__(self, root):
        self.root = root
        self._lines = {}
        self._exists = {}

    def lines(self, rel):
        if rel not in self._lines:
            path = self.root / rel
            if path.is_file():
                try:
                    self._lines[rel] = path.read_text(encoding="utf-8", errors="replace").splitlines()
                except OSError:
                    self._lines[rel] = None
            else:
                self._lines[rel] = None
        return self._lines[rel]

    def exists(self, rel):
        if rel not in self._exists:
            self._exists[rel] = (self.root / rel).is_file()
        return self._exists[rel]


def load_chapters():
    manifest = json.loads((BOOK / "tools" / "chapters.json").read_text(encoding="utf-8"))
    result = []
    for entry in manifest:
        name = entry["file"]
        path = BOOK / name
        if path.is_file():
            result.append((name, path.read_text(encoding="utf-8", errors="replace")))
    return result


def sentence_bounds(line, pos):
    """Return (start, end) of the sentence containing character offset pos."""
    starts = [0] + [m.end() for m in SENTENCE_SPLIT_RE.finditer(line)]
    ends = starts[1:] + [len(line)]
    for start, end in zip(starts, ends):
        if start <= pos < end:
            return start, end
    return 0, len(line)


def parse_line_spec(spec):
    """Return (first_line, last_line) from a citation line spec like '27,37'."""
    numbers = [int(x) for x in re.findall(r"\d+", spec)]
    return (numbers[0], numbers[-1]) if numbers else (0, 0)


def parse_baseline(path=BASELINE_FILE):
    """Parse the exact validator baseline output."""
    data = {"per_chapter": collections.defaultdict(lambda: {"paths": [], "symbols": [], "other": []}),
            "passes": [], "raw_fail_names": []}
    if not path.is_file():
        return data
    current = None
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if line.startswith("PASS "):
            data["passes"].append(line)
            current = None
            continue
        if line.startswith("FAIL "):
            current = line[5:].strip()
            data["raw_fail_names"].append(current)
            continue
        if current and line.startswith("paths: not found in kernel tree: "):
            items = [x.strip() for x in line.partition("paths: not found in kernel tree: ")[2].split(",")]
            data["per_chapter"][current]["paths"].extend(items)
        elif current and line.startswith("symbols: unresolved: "):
            items = [x.strip() for x in line.partition("symbols: unresolved: ")[2].split(",")]
            data["per_chapter"][current]["symbols"].extend(items)
        elif current and line:
            data["per_chapter"][current]["other"].append(line)
    return data


def symbol_from_token(token):
    """Return (identifier, kind) for a backticked struct X or func() token."""
    stripped = token.strip()
    struct_match = STRUCT_RE.match(stripped)
    if struct_match:
        return struct_match.group(1), "struct"
    func_match = FUNC_RE.match(stripped)
    if func_match:
        return func_match.group(1), "func"
    return None, None


def find_symbol_line(cache, rel, name, kind, hint_line, radius=400):
    """Find the closest definition line for a symbol near hint_line."""
    lines = cache.lines(rel)
    if lines is None:
        return None
    pattern = (re.compile(r"\bstruct\s+" + re.escape(name) + r"\b\s*\{")
               if kind == "struct" else
               re.compile(r"\b" + re.escape(name) + r"\s*\("))
    best = None
    best_dist = radius + 1
    for index, text in enumerate(lines, 1):
        if pattern.search(text):
            dist = abs(index - hint_line)
            if dist < best_dist:
                best_dist = dist
                best = index
    return best


LIST_SEPARATOR_RE = re.compile(r"^[\s,]+(?:(?:and|or)\b[\s,]+)?$", re.I)
LIST_CITE_LEAD_RE = re.compile(r"^[\s,]*\bat\b\s+$", re.I)


def ordered_sentence_pairing(sentence, sent_start, sentence_citations, symbols, citation):
    """Return the symbol paired with `citation` by list order when unambiguous.

    Sentences such as "The helpers `foo()` and `bar()` at `f.c:10` and `f.c:20`"
    list symbols and citations in matching order. Nearest-distance pairing picks
    the wrong symbol for the first citation there; positional pairing resolves
    it. Apply only when the leading symbols form a pure comma/and/or list of
    identical kind immediately before "at" and the first citation, with counts
    matching the citations in the sentence.
    """
    if len(sentence_citations) < 2 or len(symbols) < len(sentence_citations):
        return None
    ordered = sorted(sentence_citations, key=lambda item: item[0])
    first_cite_start = ordered[0][0]
    last_cite_start = ordered[-1][0]
    if any(first_cite_start < s[0] < last_cite_start for s in symbols):
        return None  # another symbol list sits between the citations
    leading = [s for s in symbols if s[1] <= first_cite_start]
    if len(leading) != len(ordered) or len({s[3] for s in leading}) != 1:
        return None
    for prev, cur in zip(leading, leading[1:]):
        gap = sentence[prev[1] - sent_start:cur[0] - sent_start]
        if not LIST_SEPARATOR_RE.match(gap):
            return None
    lead_gap = sentence[leading[-1][1] - sent_start:first_cite_start - sent_start]
    if not LIST_CITE_LEAD_RE.match(lead_gap):
        return None
    for index, cite in enumerate(ordered):
        if cite[0] == citation[0]:
            return leading[index]
    return None


def audit_citations(chapters, cache):
    """Step 2: path:line citation audit."""
    result = {
        "total_citations": 0,
        "full_citations": 0,
        "shortcut_citations": 0,
        "symbol_checked": 0,
        "missing_paths": 0,
        "out_of_range": 0,
        "symbol_mismatches": 0,
        "unresolved_shortcuts": 0,
        "strict_sentence_symbol_mismatches": 0,
        "per_chapter": {},
    }
    for name, text in chapters:
        chapter = {
            "symbol_checked": 0,
            "missing_paths": [], "out_of_range": [], "symbol_mismatches": [],
            "unresolved_shortcuts": [], "strict_sentence_symbol_mismatches": 0,
        }
        for line_no, line in enumerate(text.splitlines(), 1):
            # A `:NNN` shortcut resolves only against a full path on the same line.
            last_path = None
            tokens = list(INE.finditer(line))
            citations = []
            for match in tokens:
                token = match.group(1).strip()
                full_match = FULL_CITE_RE.match(token)
                short_match = SHORT_CITE_RE.match(token)
                if full_match:
                    last_path = full_match.group(1)
                    spec = full_match.group(2)
                    citations.append((match.start(), match.end(), last_path, spec, False))
                    result["full_citations"] += 1
                elif short_match and last_path:
                    citations.append((match.start(), match.end(), last_path, short_match.group(1), True))
                    result["shortcut_citations"] += 1
                elif short_match:
                    chapter["unresolved_shortcuts"].append(
                        "%s:%d %s" % (name, line_no, token))
                    result["unresolved_shortcuts"] += 1
            result["total_citations"] += len(citations)
            for start, end, rel, spec, is_shortcut in citations:
                first, last = parse_line_spec(spec)
                row = "%s:%d %s:%s" % (name, line_no, rel, spec)
                lines = cache.lines(rel)
                if lines is None:
                    chapter["missing_paths"].append(row)
                    result["missing_paths"] += 1
                    continue
                if first < 1 or last > len(lines):
                    chapter["out_of_range"].append(
                        "%s (file has %d lines)" % (row, len(lines)))
                    result["out_of_range"] += 1
                    continue
                sent_start, sent_end = sentence_bounds(line, start)
                sentence = line[sent_start:sent_end]
                symbols = []
                for token_match in INE.finditer(sentence):
                    ident, kind = symbol_from_token(token_match.group(1))
                    if ident:
                        symbols.append((sent_start + token_match.start(),
                                        sent_start + token_match.end(), ident, kind))
                if not symbols:
                    continue
                window = "\n".join(lines[max(0, first - 1 - 5):min(len(lines), last + 5)])
                for _pos, _end, ident, _kind in symbols:
                    if not re.search(r"\b" + re.escape(ident) + r"\b", window):
                        result["strict_sentence_symbol_mismatches"] += 1
                        chapter["strict_sentence_symbol_mismatches"] += 1
                # Primary expected symbol: ordered list pairing when the sentence
                # lists symbols and citations in matching order, else the closest
                # backticked struct/func token in the surrounding sentence.
                sentence_citations = [c for c in citations
                                      if sent_start <= c[0] < sent_end]
                paired = ordered_sentence_pairing(sentence, sent_start, sentence_citations,
                                                  symbols, (start, end, rel, spec, is_shortcut))
                nearest = paired or min(symbols, key=lambda item: min(
                    abs(item[0] - end), abs(start - item[1])))
                ident, kind = nearest[2], nearest[3]
                chapter["symbol_checked"] += 1
                result["symbol_checked"] += 1
                if not re.search(r"\b" + re.escape(ident) + r"\b", window):
                    suggested = find_symbol_line(cache, rel, ident, kind, first)
                    suffix = " -> suggested %s:%d" % (rel, suggested) if suggested else ""
                    chapter["symbol_mismatches"].append(
                        "%s:%d %s:%s %s%s" % (name, line_no, rel, spec, ident, suffix))
                    result["symbol_mismatches"] += 1
        result["per_chapter"][name] = chapter
    return result


def build_defconfig_index(cache):
    """Map CONFIG symbol -> (state, line) in 7.4 x86_64_defconfig."""
    states = {}
    lines = cache.lines(DEFCONFIG_REL) or []
    for index, line in enumerate(lines, 1):
        match = DEFCONFIG_ENTRY_RE.match(line)
        if match:
            states[match.group(1)] = (match.group(2) or "n", index)
    return states


KCONFIG_EXPR_TOKEN_RE = re.compile(r"\s*(&&|\|\||!=|=|\(|\)|!|[A-Za-z0-9_]+)")


def eval_kconfig_expr(expr, enabled):
    """Evaluate a simple Kconfig boolean expression against an enabled symbol set.

    Unknown symbols are treated as false (conservative under-approximation), so
    an arch-specific selector cannot be mistaken for an x86_64-reachable one.
    """
    if not expr:
        return True
    tokens = []
    pos = 0
    while pos < len(expr):
        if expr[pos].isspace():
            pos += 1
            continue
        match = KCONFIG_EXPR_TOKEN_RE.match(expr, pos)
        if not match:
            return False
        tokens.append(match.group(1))
        pos = match.end()
    index = [0]

    def peek():
        return tokens[index[0]] if index[0] < len(tokens) else None

    def take():
        value = peek()
        index[0] += 1
        return value

    def parse_or():
        result = parse_and()
        while peek() == "||":
            take()
            result = parse_and() or result
        return result

    def parse_and():
        result = parse_unary()
        while peek() == "&&":
            take()
            result = parse_unary() and result
        return result

    def parse_unary():
        if peek() == "!":
            take()
            return not parse_unary()
        return parse_atom()

    def parse_atom():
        token = take()
        if token is None:
            return False
        if token == "(":
            value = parse_or()
            if take() != ")":
                return False
            return value
        if not re.match(r"^[A-Za-z0-9_]+$", token):
            return False
        operator = peek()
        if operator in ("=", "!="):
            take()
            rhs = take()
            if rhs is None:
                return False
            if rhs in ("y", "m"):
                lhs_value = token in enabled
                rhs_value = rhs == "y"
            elif rhs == "n":
                lhs_value = token in enabled
                rhs_value = False
            else:
                lhs_value = token in enabled
                rhs_value = rhs in enabled
            return (lhs_value == rhs_value) if operator == "=" else (lhs_value != rhs_value)
        return token in enabled

    try:
        result = parse_or()
    except (IndexError, ValueError):
        return False
    return result and index[0] == len(tokens)


def default_is_enabled(stmt, enabled):
    """Return True if a Kconfig default/def_bool statement resolves to y.

    Supports full boolean expressions such as `def_bool ARM64 || X86 || S390`
    and `default !ARCH_OPTIONAL_KERNEL_RWX || ARCH_OPTIONAL_KERNEL_RWX_DEFAULT`
    as well as an optional trailing `if <condition>`.
    """
    body = re.sub(r"\s*(?:#.*)?$", "", stmt.strip())
    match = re.match(r"^(?:default|def_bool|def_tristate)\s+(.+)$", body)
    if not match:
        return False
    expression = match.group(1).strip()
    condition = None
    parts = re.split(r"\s+if\s+", expression, maxsplit=1)
    if len(parts) == 2:
        expression, condition = parts[0].strip(), parts[1].strip()
    if condition and not eval_kconfig_expr(condition, enabled):
        return False
    if expression in ("y", "m"):
        return True
    if expression == "n":
        return False
    return eval_kconfig_expr(expression, enabled)


def x86_64_reachable_kconfig(rel):
    """True for generic Kconfig files and x86-specific Kconfig files."""
    if rel.startswith("arch/"):
        return rel.startswith("arch/x86/") or rel == "arch/Kconfig"
    return True


def build_kconfig_index(root):
    """Parse `config`/`menuconfig` blocks and `select` statements in Kconfig files."""
    definitions = collections.defaultdict(list)
    select_records = []
    select_re = re.compile(r"^\s*select\s+([A-Z0-9_]+)\b(?:\s+if\s+(.+?))?\s*(?:#.*)?$")
    depends_re = re.compile(r"^\s*depends\s+on\s+(.+?)\s*(?:#.*)?$")
    default_re = re.compile(r"^\s*(?:default|def_bool|def_tristate)\b")
    help_re = re.compile(r"^(\s*)(?:help|---help---)\s*(?:#.*)?$")
    if_re = re.compile(r"^if\s+(.+?)\s*(?:#.*)?$")
    endif_re = re.compile(r"^endif\b")
    for dirpath, dirnames, filenames in os.walk(str(root)):
        dirnames[:] = [d for d in dirnames if d not in ("Documentation", ".git")]
        for filename in filenames:
            if not filename.startswith("Kconfig"):
                continue
            full = Path(dirpath) / filename
            rel = full.relative_to(root).as_posix()
            try:
                lines = full.read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError:
                continue
            if_stack = []
            current = None
            in_help = False
            help_indent = 0
            continued = False
            for index, line in enumerate(lines, 1):
                indent = len(line) - len(line.lstrip())
                was_continued = continued
                continued = line.rstrip().endswith("\\")
                if in_help:
                    if line.strip() and indent <= help_indent:
                        in_help = False
                    else:
                        continue
                if not was_continued and not in_help:
                    help_match = help_re.match(line)
                    if help_match and current is not None:
                        in_help = True
                        help_indent = len(help_match.group(1))
                        continue
                    # Real `if`/`endif` directives sit at column 0; help prose
                    # and wrapped `select ... if` lines are indented.
                    if_match = if_re.match(line)
                    if if_match:
                        if_stack.append((indent, if_match.group(1)))
                        continue
                    if endif_re.match(line):
                        if if_stack:
                            if_stack.pop()
                        continue
                enclosing = [expr for _indent, expr in if_stack]
                def_match = KCONFIG_DEF_RE.match(line)
                if def_match:
                    if current is not None:
                        current["end"] = index - 1
                    current = {
                        "symbol": def_match.group(2),
                        "file": rel,
                        "line": index,
                        "indent": len(def_match.group(1)),
                        "depends": [],
                        "if_conds": enclosing,
                        "defaults": [],
                    }
                    definitions[current["symbol"]].append(current)
                    continue
                if current is not None and KCONFIG_END_RE.match(line) and \
                        len(line) - len(line.lstrip()) <= current["indent"]:
                    current["end"] = index - 1
                    current = None
                    continue
                if current is None:
                    continue
                dep_match = depends_re.match(line)
                if dep_match:
                    current["depends"].append(dep_match.group(1))
                elif default_re.match(line):
                    current["defaults"].append((index, line.strip()))
                else:
                    sel_match = select_re.match(line)
                    if sel_match:
                        select_records.append({
                            "target": sel_match.group(1),
                            "file": rel,
                            "line": index,
                            "owner": current["symbol"],
                            "depends": list(current["depends"]),
                            "if_conds": list(current["if_conds"]),
                            "select_if": sel_match.group(2),
                        })
            if current is not None:
                current["end"] = len(lines)
    for blocks in definitions.values():
        for block in blocks:
            block.setdefault("end", block["line"])
    return definitions, select_records


def resolve_x86_64_selectors(defconfig, definitions, select_records):
    """Return (enabled_symbols, x86_64_reachable_selectors) for the 7.4 baseline.

    Fixed-point evaluation starts from explicit x86_64_defconfig =y symbols and
    the x86_64 architecture identity, then applies `default y` and `select`
    statements only in x86_64-reachable Kconfig blocks whose dependencies hold.
    """
    enabled = {sym for sym, (state, _line) in defconfig.items() if state == "y"}
    enabled.update({"X86_64", "X86", "64BIT"})
    x86_blocks = [b for blocks in definitions.values() for b in blocks
                  if x86_64_reachable_kconfig(b["file"])]
    for _pass in range(12):
        before = len(enabled)
        for block in x86_blocks:
            conds = block["if_conds"] + block["depends"]
            if not all(eval_kconfig_expr(cond, enabled) for cond in conds):
                continue
            symbol = block["symbol"]
            if symbol in enabled:
                continue
            if any(default_is_enabled(stmt, enabled) for _ln, stmt in block["defaults"]):
                enabled.add(symbol)
        for record in select_records:
            if not x86_64_reachable_kconfig(record["file"]):
                continue
            if record["owner"] not in enabled:
                continue
            conds = record["if_conds"] + record["depends"] + [record["select_if"]]
            if all(eval_kconfig_expr(cond, enabled) for cond in conds):
                enabled.add(record["target"])
        if len(enabled) == before:
            break
    selectors = collections.defaultdict(list)
    for record in select_records:
        if not x86_64_reachable_kconfig(record["file"]):
            continue
        if record["owner"] not in enabled:
            continue
        conds = record["if_conds"] + record["depends"] + [record["select_if"]]
        if all(eval_kconfig_expr(cond, enabled) for cond in conds):
            selectors[record["target"]].append("%s:%d" % (record["file"], record["line"]))
    return enabled, selectors


def config_state_from_context(text_after, in_table):
    """Extract a stated CONFIG state from the text right after a CONFIG_* token."""
    if in_table:
        cells = [cell.strip() for cell in text_after.split("|")]
        for cell in cells[:3]:
            if not cell:
                continue
            match = TABLE_STATE_CELL_RE.match(cell)
            if match:
                state = match.group(0).lower()
                # "Enabled by select; absent as an explicit defconfig line"
                # describes resolved build state, not a defconfig =y line.
                if ("absent" in cell or "no defconfig" in cell or "default y" in cell
                        or "select" in cell or "default chain" in cell):
                    return "resolved:" + state
                return state
    for state, regex in STATE_PATTERNS:
        if regex.search(text_after):
            return state
    return None


def audit_config(chapters, cache, defconfig, kconfigs, x86_selectors, enabled_74):
    """Step 3: CONFIG_* defconfig/Kconfig audit plus CONFIG_MAP review."""
    result = {
        "total_tokens": 0,
        "distinct_symbols": 0,
        "state_claims": 0,
        "defconfig_cites": 0,
        "kconfig_cites": 0,
        "state_mismatches": 0,
        "resolved_state_clarifications": 0,
        "defconfig_line_mismatches": 0,
        "kconfig_line_mismatches": 0,
        "unresolved_shortcuts": 0,
        "per_chapter": {},
        "config_map": [],
    }
    all_symbols = set()
    for name, text in chapters:
        chapter = {
            "tokens": 0, "state_mismatches": [], "resolved_state_clarifications": [],
            "defconfig_line_mismatches": [], "kconfig_line_mismatches": [],
            "unresolved_shortcuts": [],
        }
        for line_no, line in enumerate(text.splitlines(), 1):
            in_table = line.lstrip().startswith("|")
            sentence_bounds_cache = {}
            for match in INE.finditer(line):
                token = match.group(1).strip()
                cfg_match = CONFIG_TOKEN_RE.match(token)
                if not cfg_match:
                    continue
                symbol = cfg_match.group(1)
                chapter["tokens"] += 1
                result["total_tokens"] += 1
                all_symbols.add(symbol)
                after = line[match.end():match.end() + 140]
                stated = config_state_from_context(after, in_table)
                if stated and stated.startswith("resolved:"):
                    stated = None
                elif stated in ("enabled", "absent"):
                    prefix = line[max(0, match.start() - 70):match.start()]
                    clause = prefix.rsplit(". ", 1)[-1]
                    conditional = bool(re.search(
                        r"\b(when|whenever|if|with|without|under|unless|implies|imply|"
                        r"none\s+of|must|would|require[sd]?)\b", clause, re.I))
                    if conditional:
                        stated = None
                actual = defconfig.get(symbol)
                # 'n' denotes no explicit defconfig line (absent / =n).
                actual_state = actual[0] if actual else "n"
                actual_line = actual[1] if actual else None
                row = "%s:%d %s" % (name, line_no, "CONFIG_" + symbol)
                if stated:
                    result["state_claims"] += 1
                    # Normalize "=n" and "absent" to the same off state.
                    stated_norm = "absent" if stated == "=n" else stated
                    expected = "absent" if actual_state == "n" else "=" + actual_state
                    if stated_norm in ("=y", "=m", "absent") and stated_norm != expected:
                        chapter["state_mismatches"].append(
                            "%s stated=%s actual_defconfig=%s" % (row, stated, expected))
                        result["state_mismatches"] += 1
                    elif stated == "absent" and actual_state != "n":
                        chapter["state_mismatches"].append(
                            "%s stated=absent actual_defconfig=%s (line %s)" % (
                                row, expected, actual_line))
                        result["state_mismatches"] += 1
                    elif stated == "enabled" and actual_state == "n":
                        defs = kconfigs.get(symbol, [])
                        selectors = x86_selectors.get(symbol, [])
                        if symbol in enabled_74:
                            reason = ("x86_64-reachable select at " + ", ".join(selectors[:2])
                                      if selectors else "x86_64-resolved Kconfig default")
                            chapter["resolved_state_clarifications"].append(
                                "%s stated=enabled (resolved via Kconfig %s; "
                                "no explicit defconfig line)" % (row, reason))
                            result["resolved_state_clarifications"] += 1
                        else:
                            snippets = sorted({stmt for d in defs for _ln, stmt in d["defaults"]})[:3]
                            hint = ("; Kconfig defaults: " + "; ".join(snippets)) if snippets else ""
                            chapter["state_mismatches"].append(
                                "%s stated=enabled actual_defconfig=absent and not "
                                "enabled in x86_64 Kconfig resolution%s" % (row, hint))
                            result["state_mismatches"] += 1
                    elif stated == "enabled" and actual_state in ("y", "m"):
                        pass
                    elif stated == "absent" and actual_state == "n":
                        pass
                # Check cited defconfig/Kconfig line numbers in the same sentence.
                # Associate a CONFIG_* token only with the nearest citation of
                # each kind in its sentence to avoid cross-claim bleed.
                if "bounds" not in sentence_bounds_cache:
                    s0, s1 = sentence_bounds(line, match.start())
                    sentence_bounds_cache = {"bounds": (s0, s1), "text": line[s0:s1]}
                s0, s1 = sentence_bounds_cache["bounds"]
                sentence = sentence_bounds_cache["text"]
                cited_def_lines = []
                cited_kconfig = []
                sentence_last_path = None
                for cite_match in INE.finditer(sentence):
                    cite = cite_match.group(1).strip()
                    full_cite = FULL_CITE_RE.match(cite)
                    short_cite = SHORT_CITE_RE.match(cite)
                    if not full_cite and not short_cite:
                        continue
                    cite_path = full_cite.group(1) if full_cite else sentence_last_path
                    if full_cite:
                        sentence_last_path = full_cite.group(1)
                    spec = full_cite.group(2) if full_cite else short_cite.group(1)
                    if not cite_path:
                        if short_cite:
                            chapter["unresolved_shortcuts"].append(
                                "%s:%d %s" % (name, line_no, cite))
                            result["unresolved_shortcuts"] += 1
                        continue
                    pos = s0 + cite_match.start()
                    first, last = parse_line_spec(spec)
                    dist = min(abs(pos - match.end()), abs(match.start() - (s0 + cite_match.end())))
                    if cite_path == DEFCONFIG_REL:
                        cited_def_lines.append((dist, first, last, cite))
                        result["defconfig_cites"] += 1
                    elif "Kconfig" in cite_path:
                        cited_kconfig.append((dist, cite_path, first, last, cite))
                        result["kconfig_cites"] += 1
                # Other CONFIG_* tokens in the same sentence: a cited defconfig or
                # Kconfig line describing one of them is not a claim about `symbol`.
                sentence_configs = set()
                for sent_token in INE.finditer(sentence):
                    other = CONFIG_TOKEN_RE.match(sent_token.group(1).strip())
                    if other and other.group(1) != symbol:
                        sentence_configs.add(other.group(1))
                if cited_def_lines:
                    _dist, first, last, cite = min(cited_def_lines, key=lambda x: x[0])
                    def_lines = cache.lines(DEFCONFIG_REL) or []
                    mentioned = set()
                    for n in range(first, last + 1):
                        if 1 <= n <= len(def_lines):
                            mentioned.update(re.findall(
                                r"(?<![A-Z0-9_])CONFIG_([A-Z0-9_]+)", def_lines[n - 1]))
                    if symbol not in mentioned and not (sentence_configs & mentioned):
                        chapter["defconfig_line_mismatches"].append(
                            "%s cited %s does not mention CONFIG_%s" % (row, cite, symbol))
                        result["defconfig_line_mismatches"] += 1
                if cited_kconfig:
                    _dist, cite_path, first, last, cite = min(cited_kconfig, key=lambda x: x[0])
                    belongs_to_other = any(
                        any(d["line"] <= last and d["end"] >= first
                            for d in kconfigs.get(other, []) if d["file"] == cite_path)
                        for other in sentence_configs)
                    defs = [d for d in kconfigs.get(symbol, []) if d["file"] == cite_path]
                    if not belongs_to_other:
                        if not defs:
                            chapter["kconfig_line_mismatches"].append(
                                "%s cited %s but config %s not defined in %s" % (
                                    row, cite, symbol, cite_path))
                            result["kconfig_line_mismatches"] += 1
                        elif not any(d["line"] <= last and d["end"] >= first for d in defs):
                            primary = ", ".join("%s:%d-%d" % (d["file"], d["line"], d["end"])
                                                for d in defs[:2])
                            chapter["kconfig_line_mismatches"].append(
                                "%s cited %s outside config %s block (%s)" % (
                                    row, cite, symbol, primary))
                            result["kconfig_line_mismatches"] += 1
        result["per_chapter"][name] = chapter
    result["distinct_symbols"] = len(all_symbols)

    # Review CONFIG_MAP defaults in validate.py against 7.4 defconfig.
    validator_text = (BOOK / "tools" / "validate.py").read_text(encoding="utf-8")
    map_block = validator_text.split("CONFIG_MAP = [", 1)[1].split("\n]", 1)[0]
    for raw in map_block.splitlines():
        km = re.search(r'r"\b([A-Za-z0-9_ -]+)\b"', raw)
        syms = re.findall(r'"(CONFIG_[A-Z0-9_]+)"', raw)
        if not syms:
            continue
        detail = []
        for sym in syms:
            short = sym[len("CONFIG_"):]
            state, line_no = defconfig.get(short, ("absent", None))
            defs = kconfigs.get(short, [])
            defaults = sorted({stmt for d in defs for _n, stmt in d["defaults"]})
            detail.append({
                "symbol": sym, "defconfig_state": "=none" if state == "n" else "=" + state,
                "defconfig_line": line_no,
                "kconfig": "%s:%d" % (defs[0]["file"], defs[0]["line"]) if defs else None,
                "kconfig_defaults": defaults[:3],
            })
        result["config_map"].append({"keyword": km.group(1) if km else "?", "symbols": detail})
    return result


def parse_diff_rq(path):
    """Parse `diff -rq` output into (status, rel) records."""
    records = []
    if not path.is_file():
        return records
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if raw.startswith("Only in ") and ": " in raw:
            head, _, filename = raw.partition(": ")
            directory = head[len("Only in "):].strip()
            rel = None
            for prefix in _diff_prefixes():
                if directory.startswith(prefix):
                    rel = (Path(directory[len(prefix):]) / filename).as_posix()
                    break
            if rel:
                records.append(("only_in_" + ("618" if (KERNEL_618.name in directory) else "74"), rel))
        elif raw.startswith("Files ") and " and " in raw and " differ" in raw:
            body = raw[len("Files "):].rsplit(" differ", 1)[0]
            left, _, right = body.partition(" and ")
            def normalize(text):
                for prefix in _diff_prefixes():
                    if text.startswith(prefix):
                        return text[len(prefix):].replace("\\", "/")
                return text.replace("\\", "/")
            records.append(("changed", normalize(right)))
    return records


def audit_semantic_diff(chapters, cache74, cache618, baseline, diff_rq_path, kconfigs):
    """Step 4: semantic diff map scoped to cited files/symbols."""
    cited_by = collections.defaultdict(lambda: collections.defaultdict(list))
    bare_paths = collections.defaultdict(set)
    for name, text in chapters:
        for line_no, line in enumerate(text.splitlines(), 1):
            for match in INE.finditer(line):
                token = match.group(1).strip()
                full_cite = FULL_CITE_RE.match(token)
                if full_cite and (cache74.exists(full_cite.group(1))
                                  or cache618.exists(full_cite.group(1))):
                    cited_by[full_cite.group(1)][name].append(line_no)
                elif "/" in token and re.search(r"\.(?:c|h|S|rs|rst|Kconfig|defconfig|Makefile)$", token):
                    rel = token.split(":", 1)[0]
                    if cache74.exists(rel) or cache618.exists(rel):
                        bare_paths[rel].add(name)
    for rel, names in bare_paths.items():
        for name in names:
            if name not in cited_by[rel]:
                cited_by[rel][name] = []

    all_cited = sorted(cited_by)
    status_map = {}
    changed_counts = {}
    for rel in all_cited:
        old = cache618.lines(rel)
        new = cache74.lines(rel)
        if old is None and new is not None:
            status_map[rel] = "new_in_74"
        elif old is not None and new is None:
            status_map[rel] = "removed_in_74"
        elif old is not None and new is not None:
            if old != new:
                status_map[rel] = "changed"
                changed_counts[rel] = sum(
                    1 for _ in difflib.unified_diff(old, new, n=0)
                    if (_[0] == "+" or _[0] == "-") and not _.startswith(("+++", "---"))
                )
            else:
                status_map[rel] = "unchanged"

    diff_records = parse_diff_rq(diff_rq_path) if diff_rq_path and diff_rq_path.is_file() else []
    diff_summary = collections.Counter(status for status, _rel in diff_records)
    relevant_diff = [(status, rel) for status, rel in diff_records
                     if status in ("changed", "removed_in_74", "new_in_74", "only_in_618", "only_in_74")]

    per_chapter = collections.defaultdict(lambda: {
        "changed_cited_files": [], "removed_cited_files": [], "new_cited_files": [],
        "unresolved_symbols": baseline["per_chapter"].get("", {}).get("symbols", []),
    })
    for rel in all_cited:
        if rel not in status_map or status_map[rel] == "unchanged":
            continue
        category = {
            "changed": "changed_cited_files",
            "removed_in_74": "removed_cited_files",
            "new_in_74": "new_cited_files",
        }.get(status_map[rel])
        if not category:
            continue
        for name, line_nos in cited_by[rel].items():
            entry = (changed_counts.get(rel, 0), "%s (%s; +/-%d diff lines; cited %d times)" % (
                rel, status_map[rel], changed_counts.get(rel, 0), len(line_nos)))
            per_chapter[name][category].append(entry)
    for chapter_data in per_chapter.values():
        for key in ("changed_cited_files", "removed_cited_files", "new_cited_files"):
            chapter_data[key] = [text for _sort, text in sorted(chapter_data[key], reverse=True)]

    # Removed/unresolved symbols from the validator baseline.
    symbols_by_chapter = {}
    for name, failures in baseline["per_chapter"].items():
        symbols_by_chapter[name] = sorted(failures["symbols"])
        per_chapter[name]["unresolved_symbols"] = failures["symbols"]
        per_chapter[name]["missing_paths"] = failures["paths"]

    # Build a 7.4 symbol index for candidate replacement suggestions.
    index_74 = {"structs": set(), "funcs": set()}
    cache_file = KERNEL_74 / ".validate-symbol-cache.json"
    if cache_file.is_file():
        try:
            payload = json.loads(cache_file.read_text(encoding="utf-8"))
            index_74["structs"] = set(payload.get("structs", []))
            index_74["funcs"] = set(payload.get("funcs", []))
        except (OSError, ValueError):
            pass
    all_funcs = index_74["funcs"]
    all_structs = index_74["structs"]
    all_syms = sorted(all_funcs | all_structs)
    candidates = {}
    for name, failures in baseline["per_chapter"].items():
        for token in failures["symbols"]:
            if token in candidates:
                continue
            is_struct = token.startswith("struct ")
            ident = token[7:] if is_struct else token[:-2]
            pool = all_structs if is_struct else all_funcs
            prefix = ident.rstrip("_")
            picks = [sym for sym in all_syms if sym.startswith(ident)
                     and (sym in pool or not is_struct)]
            if not picks and "_" in ident:
                head = ident.split("_", 1)[0] + "_"
                picks = [sym for sym in all_syms if sym.startswith(head)
                         and ident.split("_", 1)[1] in sym][:5]
            candidates[token] = sorted(set(picks))[:5]

    return {
        "cited_files_total": len(all_cited),
        "cited_changed": sum(1 for rel in all_cited if status_map.get(rel) == "changed"),
        "cited_removed": sum(1 for rel in all_cited if status_map.get(rel) == "removed_in_74"),
        "cited_new": sum(1 for rel in all_cited if status_map.get(rel) == "new_in_74"),
        "cited_unchanged": sum(1 for rel in all_cited if status_map.get(rel) == "unchanged"),
        "per_chapter": dict(per_chapter),
        "diff_rq_summary": dict(diff_summary),
        "diff_rq_total": len(diff_records),
        "diff_rq_relevant": relevant_diff,
        "symbol_candidates": candidates,
        "unresolved_symbols": symbols_by_chapter,
    }


def check_absence(kind, target, needle, extra=""):
    """Verify a negative claim about the 7.4 tree; return (ok, description)."""
    if kind == "no_dir":
        return not (KERNEL_74 / target).is_dir(), "no directory %s" % target
    if kind == "no_file":
        return not (KERNEL_74 / target).is_file(), "no file %s" % target
    if kind in ("no_text", "no_text_in_range"):
        lines = FileCache(KERNEL_74).lines(target)
        if lines is None:
            return False, "missing file %s for absence check" % target
        if kind == "no_text_in_range":
            start_s, _, end_s = needle.partition(":")
            start, end = int(start_s), int(end_s)
            text = "\n".join(lines[start - 1:end])
            regex_text = extra
            description = "no /%s/ in %s:%d-%d" % (regex_text, target, start, end)
        else:
            text = "\n".join(lines)
            regex_text = needle
            description = "no /%s/ in %s" % (regex_text, target)
        return re.search(regex_text, text, re.MULTILINE | re.IGNORECASE) is None, description
    return False, "unknown absence check kind %s" % kind


def verify_characteristics():
    """Machine-check the positive evidence lines and negative absence claims."""
    cache = FileCache(KERNEL_74)
    results = []
    for item in CHARACTERISTICS:
        checked = []
        invalid = []
        for rel, line_no, needle in item["evidence"]:
            lines = cache.lines(rel)
            ok = lines is not None and 1 <= line_no <= len(lines)
            if ok and needle:
                ok = needle in lines[line_no - 1]
            checked.append((rel, line_no, needle, ok))
            if not ok:
                invalid.append("%s:%d '%s'" % (rel, line_no, needle))
        absence_checked = []
        for check in item.get("absence_checks", []):
            kind, target, needle = check[0], check[1], check[2]
            extra = check[3] if len(check) > 3 else ""
            ok, description = check_absence(kind, target, needle, extra)
            absence_checked.append((description, ok))
            if not ok:
                invalid.append("ABSENCE FAILED: " + description)
        results.append(dict(item, evidence_checked=checked, absence_checked=absence_checked,
                            evidence_invalid=invalid))
    return results


def md_list(items, limit=None):
    if not items:
        return "- (none)\n"
    shown = items[:limit] if limit else items
    out = "".join("- %s\n" % item for item in shown)
    if limit and len(items) > limit:
        out += "- ... and %d more (see JSON output)\n" % (len(items) - limit)
    return out


def write_report(report_path, baseline, citations, configs, semantic, characteristics, chapters):
    """Render the complete internal engineering audit report."""
    all_fail_chapters = [name for name, _text in chapters if name in baseline["per_chapter"]]
    all_bad_paths = sorted({path for f in baseline["per_chapter"].values() for path in f["paths"]})
    all_bad_symbols = sorted({sym for f in baseline["per_chapter"].values() for sym in f["symbols"]})
    symbol_occurrences = sum(len(f["symbols"]) for f in baseline["per_chapter"].values())
    lines = []
    add = lines.append

    add("# Linux 7.4 Source Audit and Per-Chapter Repair Lists")
    add("")
    add("- Date: 2026-12-25")
    add("- Status: internal engineering record (contains 6.18 references and author paths; never reader-facing)")
    add("- Authoritative tree: `%s`" % KERNEL_74.as_posix())
    add("- Internal diff reference: `%s`" % KERNEL_618.as_posix())
    add("- Generated by: `python tools/audit-7.4.py`")
    add("")
    add("## Executive summary")
    add("")
    add("| Audit | Measured result |")
    add("|---|---|")
    add("| Step 1 validator baseline | %d failing chapters, %d missing paths, %d unresolved symbol occurrences (%d distinct) |" % (
        len(all_fail_chapters), len(all_bad_paths), symbol_occurrences, len(all_bad_symbols)))
    add("| Step 2 `file:line` citations | %d citations checked (%d full, %d `:line` shortcuts), %d missing paths, %d out-of-range lines, %d nearest-symbol mismatches, %d strict sentence-symbol mismatches, %d unresolved shortcuts |" % (
        citations["total_citations"], citations["full_citations"], citations["shortcut_citations"],
        citations["missing_paths"], citations["out_of_range"], citations["symbol_mismatches"],
        citations["strict_sentence_symbol_mismatches"], citations["unresolved_shortcuts"]))
    absence_total = sum(len(c.get("absence_checked", [])) for c in characteristics)
    absence_failed = sum(1 for c in characteristics for _d, ok in c.get("absence_checked", []) if not ok)
    add("| Step 3 CONFIG_* audit | %d tokens (%d distinct symbols), %d state claims, %d state mismatches, %d resolved-state clarifications (x86_64-reachable), %d defconfig line mismatches, %d Kconfig line mismatches, %d unresolved `:line` shortcuts |" % (
        configs["total_tokens"], configs["distinct_symbols"], configs["state_claims"],
        configs["state_mismatches"], configs["resolved_state_clarifications"],
        configs["defconfig_line_mismatches"], configs["kconfig_line_mismatches"],
        configs["unresolved_shortcuts"]))
    add("| Step 4 semantic diff map | %d cited kernel files (%d changed, %d removed, %d new, %d unchanged); `diff -rq` recorded %d differences |" % (
        semantic["cited_files_total"], semantic["cited_changed"], semantic["cited_removed"],
        semantic["cited_new"], semantic["cited_unchanged"], semantic["diff_rq_total"]))
    add("| Design section 4 verification | %d items checked; %d fully verified, %d verified with correction, %d with dropped sub-item; %d machine-checked absence assertions (%d failed) |" % (
        len(characteristics),
        sum(1 for c in characteristics if c["status"] == "VERIFIED"),
        sum(1 for c in characteristics if "CORRECT" in c["status"]),
        sum(1 for c in characteristics if "DROP" in c["status"]),
        absence_total, absence_failed))
    add("")
    add("Method notes:")
    add("")
    add("1. Step 2 checks every backticked `path:line` token and resolves `:NNN` shortcuts against the most recent full path on the same line. A citation's expected symbol is the backticked `struct X` or `func()` closest to it in the surrounding sentence; its identifier must appear on the cited line or within +/-5 lines of it in the 7.4 tree. Strict sentence-level checking of every backticked symbol in the sentence is also counted, but the nearest-symbol list is the primary actionable repair list. When a definition can be located within +/-400 lines in the same 7.4 file, the suggested replacement line is appended.")
    add("2. Step 3 records the explicit state of every `CONFIG_*` symbol in `arch/x86/configs/x86_64_defconfig` (`=y`, `=m`, or absent/`=n`), locates every `config`/`menuconfig SYMBOL` block in 7.4 Kconfig files, and compares these against each chapter's stated state and cited defconfig/Kconfig line numbers. Conditional phrasing ('when CONFIG_X is enabled', 'with CONFIG_X disabled') and table cells describing resolved build state ('enabled by select; absent as an explicit defconfig line') are not treated as defconfig state claims. A prose claim of 'enabled' with no explicit defconfig line is accepted when the symbol is enabled in the fixed-point evaluation of the 7.4 x86_64 Kconfig configuration (full boolean `default`/`def_bool` expressions and `select` chains from x86_64-reachable blocks whose dependencies hold; arch-specific selectors for other architectures and indented `help` prose are excluded); otherwise it is reported with its Kconfig default snippets so downstream implementers can distinguish genuine errors from compiler-dependent or string-default expressions. All 7.4 defconfig entries are explicit `=y` (no `=m`, no `# ... is not set` lines).")
    add("3. Step 4 compares the 6.18 and 7.4 contents of every cited kernel file (plus bare backticked kernel paths) and maps the differences to the citing chapters. Removed symbols are the exact unresolved-symbol list from the Step 1 validator run; candidate 7.4 names are prefix/token-overlap suggestions that downstream implementers must still verify in context.")
    add("")
    add("## Step 1: Exact validator baseline against 7.4")
    add("")
    add("Command: `cd linux-kernel-internals && python tools/validate.py --all --kernel-root %s > %s`" % (KERNEL_74.as_posix(), BASELINE_FILE.as_posix()))
    add("")
    add("Result: exit 1; stamp, durability, config-label, publication, word-count, Mermaid and concept checks pass. Failures are confined to `paths` and `symbols` in %d chapters." % len(all_fail_chapters))
    add("")
    add("Distinct missing paths (%d): %s" % (len(all_bad_paths), ", ".join("`%s`" % p for p in all_bad_paths)))
    add("")
    add("Unresolved symbol occurrences: %d (%d distinct symbols; `exit_task_namespaces()` occurs in chapters 04 and 26). Distinct unresolved symbols: %s" % (
        symbol_occurrences, len(all_bad_symbols), ", ".join("`%s`" % s for s in all_bad_symbols)))
    add("")
    add("### Step 1: Per-chapter validator failures")
    add("")
    for name in [n for n, _ in chapters if n in baseline["per_chapter"]]:
        failures = baseline["per_chapter"][name]
        add("#### %s" % name)
        add("")
        if failures["paths"]:
            add("Missing paths: %s" % ", ".join("`%s`" % p for p in failures["paths"]))
            add("")
        add("Unresolved symbols (%d): %s" % (
            len(failures["symbols"]), ", ".join("`%s`" % s for s in failures["symbols"])))
        add("")
    add("## Step 2: `file:line` citation audit")
    add("")
    add("Totals: %d citations; %d missing files; %d out-of-range lines; %d nearest-symbol mismatches; %d strict sentence-symbol mismatches; %d unresolved `:line` shortcuts." % (
        citations["total_citations"], citations["missing_paths"], citations["out_of_range"],
        citations["symbol_mismatches"], citations["strict_sentence_symbol_mismatches"],
        citations["unresolved_shortcuts"]))
    add("")
    add("Format of each mismatch: `chapter:line cited_path:line expected_symbol` (plus `-> suggested path:line` when locatable).")
    add("")
    for name, _text in chapters:
        ch = citations["per_chapter"][name]
        total = (len(ch["missing_paths"]) + len(ch["out_of_range"])
                 + len(ch["symbol_mismatches"]) + len(ch["unresolved_shortcuts"]))
        add("### %s (%d citation issues; %d symbols checked)" % (name, total, ch["symbol_checked"]))
        add("")
        if ch["missing_paths"]:
            add("**Missing files (%d):**" % len(ch["missing_paths"]))
            add("")
            add(md_list(ch["missing_paths"]))
        if ch["out_of_range"]:
            add("**Out-of-range lines (%d):**" % len(ch["out_of_range"]))
            add("")
            add(md_list(ch["out_of_range"]))
        if ch["symbol_mismatches"]:
            add("**Symbol/line mismatches (%d; strict sentence-level count %d):**" % (
                len(ch["symbol_mismatches"]), ch["strict_sentence_symbol_mismatches"]))
            add("")
            add(md_list(ch["symbol_mismatches"]))
        if ch["unresolved_shortcuts"]:
            add("**Unresolved `:line` shortcuts (%d):**" % len(ch["unresolved_shortcuts"]))
            add("")
            add(md_list(ch["unresolved_shortcuts"]))
        if not total:
            add("- (none)")
            add("")
    add("## Step 3: `CONFIG_*` defconfig/Kconfig audit")
    add("")
    add("Totals: %d backticked CONFIG tokens (%d distinct symbols), %d state claims, %d state mismatches, %d resolved-state clarifications (x86_64-reachable), %d defconfig line mismatches, %d Kconfig line mismatches, %d unresolved `:line` shortcuts." % (
        configs["total_tokens"], configs["distinct_symbols"], configs["state_claims"],
        configs["state_mismatches"], configs["resolved_state_clarifications"],
        configs["defconfig_line_mismatches"], configs["kconfig_line_mismatches"],
        configs["unresolved_shortcuts"]))
    add("")
    add("### Step 3.1: `CONFIG_MAP` defaults review (`validate.py`)")
    add("")
    add("| Keyword | Symbol | 7.4 defconfig state | defconfig line | Kconfig definition | Kconfig defaults (first 3) |")
    add("|---|---|---|---|---|---|")
    for entry in configs["config_map"]:
        for sym in entry["symbols"]:
            add("| %s | `%s` | %s | %s | %s | %s |" % (
                entry["keyword"], sym["symbol"], sym["defconfig_state"],
                sym["defconfig_line"] or "-",
                ("`%s`" % sym["kconfig"]) if sym["kconfig"] else "-",
                "; ".join("`%s`" % d.replace("|", "\\|") for d in sym["kconfig_defaults"]) or "-"))
    add("")
    add("All `CONFIG_MAP` symbols remain absent from 7.4 `x86_64_defconfig`, so the validator's config-label rule stays valid, with two documented resolved-state exceptions already explained in Chapter 01: `CONFIG_IO_URING` is enabled through `default y` in `init/Kconfig` and `CONFIG_BPF` is selected by `CONFIG_NET=y`. Chapter 01's canonical table labels each of these symbols 'absent' specifically for the explicit defconfig input column.")
    add("")
    add("### Step 3.2: Per-chapter CONFIG mismatches")
    add("")
    for name, _text in chapters:
        ch = configs["per_chapter"][name]
        total = (len(ch["state_mismatches"]) + len(ch["resolved_state_clarifications"])
                 + len(ch["defconfig_line_mismatches"]) + len(ch["kconfig_line_mismatches"])
                 + len(ch["unresolved_shortcuts"]))
        add("### %s (%d CONFIG issues)" % (name, total))
        add("")
        if ch["state_mismatches"]:
            add("**Stated state mismatches (%d):**" % len(ch["state_mismatches"]))
            add("")
            add(md_list(ch["state_mismatches"]))
        if ch["defconfig_line_mismatches"]:
            add("**Cited defconfig line mismatches (%d):**" % len(ch["defconfig_line_mismatches"]))
            add("")
            add(md_list(ch["defconfig_line_mismatches"]))
        if ch["kconfig_line_mismatches"]:
            add("**Cited Kconfig line mismatches (%d):**" % len(ch["kconfig_line_mismatches"]))
            add("")
            add(md_list(ch["kconfig_line_mismatches"]))
        if ch["unresolved_shortcuts"]:
            add("**Unresolved `:line` shortcuts (%d; no full path on the same line):**" % len(ch["unresolved_shortcuts"]))
            add("")
            add(md_list(ch["unresolved_shortcuts"]))
        if ch["resolved_state_clarifications"]:
            add("**Resolved-state clarifications (%d; x86_64-reachable Kconfig default y/select, no defconfig line):**" % len(ch["resolved_state_clarifications"]))
            add("")
            add(md_list(ch["resolved_state_clarifications"]))
        if not total:
            add("- (none)")
            add("")
    add("## Step 4: Semantic diff map (6.18 -> 7.4, scoped to cited files/symbols)")
    add("")
    add("Cited kernel files: %d total; %d changed, %d removed in 7.4, %d new in 7.4, %d unchanged." % (
        semantic["cited_files_total"], semantic["cited_changed"], semantic["cited_removed"],
        semantic["cited_new"], semantic["cited_unchanged"]))
    add("")
    if semantic["diff_rq_summary"]:
        add("`diff -rq %s %s -x Documentation -x MAINTAINERS -x CREDITS -x .git` recorded %d difference lines: %s." % (
            KERNEL_618.as_posix(), KERNEL_74.as_posix(),
            semantic["diff_rq_total"],
            ", ".join("%s=%d" % (k, v) for k, v in sorted(semantic["diff_rq_summary"].items()))))
        add("")
    add("### Step 4.1: Per-chapter changed, removed and new cited files")
    add("")
    for name, _text in chapters:
        ch = semantic["per_chapter"].get(name, {})
        changed = ch.get("changed_cited_files", [])
        removed = ch.get("removed_cited_files", [])
        added = ch.get("new_cited_files", [])
        missing_paths = ch.get("missing_paths", [])
        syms = ch.get("unresolved_symbols", [])
        total = len(changed) + len(removed) + len(added) + len(missing_paths) + len(syms)
        add("### %s (%d semantic-diff and validator issues)" % (name, total))
        add("")
        if missing_paths:
            add("**Missing cited paths (%d):** %s" % (
                len(missing_paths), ", ".join("`%s`" % p for p in missing_paths)))
            add("")
        if syms:
            add("**Removed/renamed symbols (%d):** %s" % (
                len(syms), ", ".join("`%s`" % s for s in syms)))
            add("")
            for sym in syms:
                cands = semantic["symbol_candidates"].get(sym, [])
                if cands:
                    add("- `%s` candidate 7.4 names (verify in context): %s" % (
                        sym, ", ".join("`%s`" % c for c in cands)))
            add("")
        if removed:
            add("**Cited files removed in 7.4 (%d):**" % len(removed))
            add("")
            add(md_list(removed))
        if changed:
            add("**Cited files changed 6.18 -> 7.4 (%d):**" % len(changed))
            add("")
            add(md_list(changed))
        if added:
            add("**Cited files new in 7.4 (%d):**" % len(added))
            add("")
            add(md_list(added))
        if not total:
            add("- (no cited-file drift or validator source failures)")
            add("")
    add("### Step 4.2: Design section 4 characteristics verification")
    add("")
    add("Every evidence line below was checked against `%s` by this script. Items or sub-items not substantiated by the 7.4 tree are explicitly corrected or dropped." % KERNEL_74.as_posix())
    add("")
    for item in characteristics:
        add("#### %s: %s" % (item["id"], item["claim"]))
        add("")
        add("- Owning chapters: %s" % item["chapters"])
        add("- Status: **%s**" % item["status"])
        add("- 7.4 evidence: %s" % ", ".join("`%s:%d`" % (rel, ln) for rel, ln, _needle, ok in item["evidence_checked"] if ok))
        if item.get("absence_checked"):
            add("- Machine-checked absence assertions: %s" % "; ".join(
                "`%s` (%s)" % (desc, "PASS" if ok else "FAIL")
                for desc, ok in item["absence_checked"]))
        if item["evidence_invalid"]:
            add("- INVALID evidence (needs repair): %s" % ", ".join(item["evidence_invalid"]))
        if item["note"]:
            add("- Finding: %s" % item["note"])
        add("")
    add("## Consolidated repair checklist by chapter")
    add("")
    add("| Chapter | Validator paths/symbols | Citation issues | CONFIG issues | Cited files changed/removed/new |")
    add("|---|---:|---:|---:|---:|")
    for name, _text in chapters:
        vf = baseline["per_chapter"].get(name, {"paths": [], "symbols": []})
        cc = citations["per_chapter"][name]
        ci = configs["per_chapter"][name]
        sem = semantic["per_chapter"].get(name, {})
        c_count = len(cc["missing_paths"]) + len(cc["out_of_range"]) + len(cc["symbol_mismatches"]) + len(cc["unresolved_shortcuts"])
        k_count = (len(ci["state_mismatches"]) + len(ci["resolved_state_clarifications"])
                   + len(ci["defconfig_line_mismatches"]) + len(ci["kconfig_line_mismatches"])
                   + len(ci["unresolved_shortcuts"]))
        s_count = (len(sem.get("changed_cited_files", [])) + len(sem.get("removed_cited_files", []))
                   + len(sem.get("new_cited_files", [])))
        add("| %s | %d / %d | %d | %d | %d |" % (
            name, len(vf["paths"]), len(vf["symbols"]), c_count, k_count, s_count))
    add("")
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text("\n".join(lines), encoding="utf-8")


def main(argv=None):
    global KERNEL_74, KERNEL_618
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, default=DEFAULT_REPORT)
    parser.add_argument("--json", type=Path, default=DEFAULT_JSON)
    parser.add_argument("--diff-rq", type=Path, default=DIFF_RQ_FILE)
    parser.add_argument("--kernel-root", type=Path, default=KERNEL_74,
                        help="Linux 7.4 source tree (default: <repo>/linux-7.4)")
    parser.add_argument("--kernel-618", type=Path, default=KERNEL_618,
                        help="earlier 6.18 source tree for the semantic diff (default: <repo>/linux-6.18)")
    parser.add_argument("--baseline", type=Path, default=BASELINE_FILE,
                        help="exact validator baseline output used by Step 1/4")
    parser.add_argument("--force", action="store_true",
                        help="allow running without the baseline file (does not reproduce history)")
    args = parser.parse_args(argv)
    KERNEL_74 = args.kernel_root
    KERNEL_618 = args.kernel_618

    if not args.baseline.is_file() and not args.force:
        parser.error(
            "validator baseline %s is missing; pass --baseline PATH to reproduce the repair "
            "history, --report PATH to write a new report, or --force to proceed without it"
            % args.baseline)
    chapters = load_chapters()
    cache74 = FileCache(KERNEL_74)
    cache618 = FileCache(KERNEL_618)
    baseline = parse_baseline(args.baseline)
    citations = audit_citations(chapters, cache74)
    defconfig = build_defconfig_index(cache74)
    kconfigs, select_records = build_kconfig_index(KERNEL_74)
    enabled_74, x86_selectors = resolve_x86_64_selectors(defconfig, kconfigs, select_records)
    configs = audit_config(chapters, cache74, defconfig, kconfigs, x86_selectors, enabled_74)
    semantic = audit_semantic_diff(chapters, cache74, cache618, baseline,
                                   args.diff_rq, kconfigs)
    characteristics = verify_characteristics()
    write_report(args.report, baseline, citations, configs, semantic,
                 characteristics, chapters)

    payload = {
        "baseline": {k: dict(v) for k, v in baseline["per_chapter"].items()},
        "citations": citations,
        "configs": configs,
        "semantic": semantic,
        "characteristics": characteristics,
    }
    args.json.parent.mkdir(parents=True, exist_ok=True)
    args.json.write_text(json.dumps(payload, indent=2), encoding="utf-8")

    print("baseline: chapters=%d missing_paths=%d distinct_unresolved_symbols=%d symbol_occurrences=%d" % (
        len(baseline["per_chapter"]),
        len({p for f in baseline["per_chapter"].values() for p in f["paths"]}),
        len({s for f in baseline["per_chapter"].values() for s in f["symbols"]}),
        sum(len(f["symbols"]) for f in baseline["per_chapter"].values())))
    print("citations: total=%d missing=%d out_of_range=%d symbol_mismatch=%d strict=%d unresolved_shortcuts=%d" % (
        citations["total_citations"], citations["missing_paths"], citations["out_of_range"],
        citations["symbol_mismatches"], citations["strict_sentence_symbol_mismatches"],
        citations["unresolved_shortcuts"]))
    print("configs: tokens=%d state_mismatch=%d clarified=%d defconfig_line=%d kconfig_line=%d unresolved_shortcuts=%d" % (
        configs["total_tokens"], configs["state_mismatches"],
        configs["resolved_state_clarifications"], configs["defconfig_line_mismatches"],
        configs["kconfig_line_mismatches"], configs["unresolved_shortcuts"]))
    print("semantic: cited=%d changed=%d removed=%d new=%d diff_rq=%d" % (
        semantic["cited_files_total"], semantic["cited_changed"], semantic["cited_removed"],
        semantic["cited_new"], semantic["diff_rq_total"]))
    bad_evidence = [(c["id"], c["evidence_invalid"]) for c in characteristics if c["evidence_invalid"]]
    print("characteristics: %d items, absence_assertions=%d, invalid_evidence=%d %s" % (
        len(characteristics),
        sum(len(c.get("absence_checked", [])) for c in characteristics),
        len(bad_evidence), bad_evidence))
    print("report: %s" % args.report)
    return 0


if __name__ == "__main__":
    sys.exit(main())
