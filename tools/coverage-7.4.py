#!/usr/bin/env python3
"""Independent major-feature candidate discovery for Linux 7.4 (internal aid).

Compares an authoritative kernel tree (--kernel-root) against an internal diff
baseline (--baseline) and emits three deterministic, sorted candidate groups:

  (a) files present only in the 7.4 tree under core subsystems
  (b) new ``config <NAME>`` lines added in Kconfig files
  (c) new ``#define`` / enum tokens added under ``include/uapi/linux/``

Documentation/, MAINTAINERS, CREDITS and .git are excluded from file diffs.
This is a discovery aid: every candidate must still be verified in the 7.4 tree.
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from collections import defaultdict
from pathlib import Path

SUBSYSTEMS = (
    "net",
    "drivers/gpu",
    "fs",
    "mm",
    "kernel",
    "io_uring",
    "security",
    "virt",
    "block",
    "include/uapi",
)
EXCLUDED_DIRS = frozenset({"Documentation", ".git"})
EXCLUDED_TOP_FILES = frozenset({"MAINTAINERS", "CREDITS"})
UAPI_PREFIX = "include/uapi/linux/"

CONFIG_RE = re.compile(r"^\s*config\s+([A-Za-z_][A-Za-z0-9_]*)\s*$")
DEFINE_RE = re.compile(r"^\s*#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)")
ENUM_START_RE = re.compile(r"^\s*enum(?:\s+[A-Za-z_][A-Za-z0-9_]*)?\s*\{")
ENUM_ENTRY_RE = re.compile(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:=\s*[^,]+)?\s*,?\s*(?:/\*.*\*/)?\s*$")


def is_kconfig(rel: str) -> bool:
    name = rel.rsplit("/", 1)[-1]
    return name == "Kconfig" or name.startswith("Kconfig.")


def iter_files(root: Path):
    """Yield (relative POSIX path, absolute Path) for non-excluded files."""
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in EXCLUDED_DIRS)
        rel_dir = Path(dirpath).relative_to(root).as_posix()
        if rel_dir == ".":
            rel_dir = ""
        for filename in sorted(filenames):
            if not rel_dir and filename in EXCLUDED_TOP_FILES:
                continue
            rel = f"{rel_dir}/{filename}" if rel_dir else filename
            yield rel, Path(dirpath) / filename


def scan_tree(root: Path):
    """Collect file paths, Kconfig symbol lines, and UAPI token lines."""
    files: set[str] = set()
    kconfig: dict[str, dict[str, int]] = {}
    uapi: dict[str, dict[str, tuple[int, str]]] = {}
    for rel, full in iter_files(root):
        files.add(rel)
        if not (is_kconfig(rel) or rel.startswith(UAPI_PREFIX)):
            continue
        try:
            text = full.read_text(encoding="utf-8", errors="replace")
        except OSError as exc:
            print(f"warning: cannot read {full}: {exc}", file=sys.stderr)
            continue
        if is_kconfig(rel):
            symbols: dict[str, int] = {}
            for lineno, line in enumerate(text.splitlines(), 1):
                match = CONFIG_RE.match(line)
                if match:
                    symbols.setdefault(match.group(1), lineno)
            kconfig[rel] = symbols
        if rel.startswith(UAPI_PREFIX) and rel.endswith(".h"):
            tokens: dict[str, tuple[int, str]] = {}
            enum_depth = 0
            for lineno, line in enumerate(text.splitlines(), 1):
                code = line.split("/*", 1)[0].strip()
                if enum_depth:
                    enum_depth += code.count("{") - code.count("}")
                    match = ENUM_ENTRY_RE.match(code)
                    if match:
                        tokens.setdefault(match.group(1), (lineno, "enum"))
                    continue
                match = DEFINE_RE.match(line)
                if match:
                    tokens.setdefault(match.group(1), (lineno, "define"))
                    continue
                if ENUM_START_RE.match(code):
                    enum_depth = max(1, code.count("{") - code.count("}"))
            uapi[rel] = tokens
    return files, kconfig, uapi


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kernel-root", required=True, type=Path,
                        help="Authoritative Linux 7.4 source tree")
    parser.add_argument("--baseline", required=True, type=Path,
                        help="Internal diff-aid baseline kernel tree")
    args = parser.parse_args()

    kernel_root = args.kernel_root.resolve()
    baseline = args.baseline.resolve()
    for label, path in (("--kernel-root", kernel_root), ("--baseline", baseline)):
        if not path.is_dir():
            parser.error(f"{label} is not a directory: {path}")

    new_files, new_kconfig, new_uapi = scan_tree(kernel_root)
    old_files, old_kconfig, old_uapi = scan_tree(baseline)

    print("=== (a) Files present only in 7.4 tree, by subsystem ===")
    for subsystem in SUBSYSTEMS:
        prefix = subsystem + "/"
        added = sorted(
            rel for rel in new_files - old_files
            if rel.startswith(prefix)
        )
        print(f"--- {subsystem} ({len(added)}) ---")
        for rel in added:
            print(rel)

    print("=== (b) New config <NAME> lines added in Kconfig files ===")
    config_hits = []
    for rel in sorted(new_kconfig):
        added = sorted(set(new_kconfig[rel]) - set(old_kconfig.get(rel, {})))
        for name in added:
            config_hits.append((rel, new_kconfig[rel][name], name))
    print(f"--- total ({len(config_hits)}) ---")
    for rel, lineno, name in config_hits:
        print(f"{rel}:{lineno} config {name}")

    print("=== (c) New #define / enum tokens added under include/uapi/linux/ ===")
    uapi_hits = []
    for rel in sorted(new_uapi):
        old = old_uapi.get(rel, {})
        for token, (lineno, kind) in sorted(new_uapi[rel].items()):
            if token not in old:
                uapi_hits.append((rel, lineno, kind, token))
    print(f"--- total ({len(uapi_hits)}) ---")
    for rel, lineno, kind, token in uapi_hits:
        print(f"{rel}:{lineno} {kind} {token}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
