#!/usr/bin/env python3
"""Validator for the Linux kernel internals book.

Checks path existence, symbol resolution, and exact-line assertions for
explicit "`symbol` ... defined/declared at `path:line`" anchors when a kernel
root is supplied.  Call-site and body-line citations are intentionally not
constrained by the exact-line rule.

Usage:
    python tools/validate.py <chapter.md>
    python tools/validate.py --fixture <file.md>
    python tools/validate.py --all
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

# Set by main() from --kernel-root or the KERNEL_ROOT environment variable.
# None means the source checks (path existence, symbol index) are skipped.
KERNEL_ROOT = None
# Set by main() from --no-cache; when True, the on-disk symbol cache is bypassed.
USE_CACHE = True

SCRIPT_DIR = Path(__file__).resolve().parent
OUTPUT_ROOT = SCRIPT_DIR.parent
MANIFEST_PATH = SCRIPT_DIR / "chapters.json"
CONCEPTS_PATH = SCRIPT_DIR / "concepts.json"
BOOK_META_PATH = SCRIPT_DIR / "book.json"


def load_book_meta():
    """Load and cache tools/book.json; raise ValueError naming the file on bad input."""
    global _BOOK_META_CACHE
    if _BOOK_META_CACHE is None:
        try:
            with BOOK_META_PATH.open("r", encoding="utf-8") as handle:
                meta = json.load(handle)
        except (OSError, ValueError) as exc:
            raise ValueError("cannot read %s: %s" % (BOOK_META_PATH.name, exc))
        if not isinstance(meta, dict):
            raise ValueError("%s must be a JSON object" % BOOK_META_PATH.name)
        for key in ("title", "covers"):
            value = meta.get(key)
            if not isinstance(value, str) or not value.strip():
                raise ValueError("%s: missing non-empty '%s'" % (BOOK_META_PATH.name, key))
        subtitle = meta.get("subtitle")
        if subtitle is not None and (not isinstance(subtitle, str) or not subtitle.strip()):
            raise ValueError("%s: 'subtitle' must be a non-empty string when present" % BOOK_META_PATH.name)
        _BOOK_META_CACHE = meta
    return _BOOK_META_CACHE


def stamp_line():
    """Return the exact validated-against line chapters and README must carry."""
    return "Validated against: %s" % load_book_meta()["covers"]


def durability_label():
    """Return the bold 'Since X.Y:' label derived from tools/book.json covers."""
    match = re.search(r"Linux\s+(\d+\.\d+)", load_book_meta()["covers"])
    if match is None:
        raise ValueError(
            "%s: cannot derive durability label from 'covers'" % BOOK_META_PATH.name
        )
    return "**Since %s:**" % match.group(1)


WORD_MIN = 10000
WORD_MAX = 15000
TOTAL_MIN = 300000
TOTAL_MAX = 600000

# Chapters that must carry a "> **Since X.Y:**" blockquote paragraph.
DURABILITY_NUMBERS = {4, 5, 16, 22, 28, 31}
DURABILITY_PREFIXES = {"04", "05", "16", "22", "28", "31"}

# Keyword -> acceptable backticked CONFIG_* tokens.  Copied verbatim from the
# Shared Chapter Procedure; a single unrelated CONFIG_* token cannot satisfy a
# keyword's requirement.
CONFIG_MAP = [
    (re.compile(r"\bMGLRU\b"), ("CONFIG_LRU_GEN",)),
    (re.compile(r"\bDAMON\b"), ("CONFIG_DAMON",)),
    (re.compile(r"\bio_uring\b"), ("CONFIG_IO_URING",)),
    (re.compile(r"\beBPF\b"), ("CONFIG_BPF",)),
    (re.compile(r"\bBPF\b"), ("CONFIG_BPF",)),
    (re.compile(r"\bKVM\b"), ("CONFIG_KVM",)),
    (re.compile(r"\bPREEMPT_RT\b"), ("CONFIG_PREEMPT_RT",)),
    (re.compile(r"\bXFS\b"), ("CONFIG_XFS_FS",)),
    (re.compile(r"\bbtrfs\b"), ("CONFIG_BTRFS_FS",)),
    (re.compile(r"\boverlayfs\b"), ("CONFIG_OVERLAY_FS",)),
    (re.compile(r"\bCET\b"), ("CONFIG_X86_USER_SHADOW_STACK", "CONFIG_X86_CET")),
    (re.compile(r"\bshadow\s+stack\b"), ("CONFIG_X86_USER_SHADOW_STACK", "CONFIG_X86_CET")),
    (re.compile(r"\bKASAN\b"), ("CONFIG_KASAN",)),
    (re.compile(r"\bRust\b"), ("CONFIG_RUST",)),
]

CONFIG_STATE_RE = re.compile(
    r"(?<![A-Za-z0-9_])(?:absent|not\s+set|enabled|disabled|=y|=m)(?![A-Za-z0-9_])",
    re.IGNORECASE,
)

# Non-x86_64 terms.  A whole consecutive "> **Then and now:**" paragraph is
# the exception unit, not a single line.
FORBIDDEN_RES = [
    re.compile(r"\bi386\b", re.IGNORECASE),
    re.compile(r"\bprotected\s+mode\b", re.IGNORECASE),
    re.compile(r"\bPAE\b", re.IGNORECASE),
    # Case-sensitive: the lowercase verb "arm" ("arm the timer") is ordinary
    # English, not a reference to the ARM architecture.
    re.compile(r"\bARM\b"),
    re.compile(r"\bRISC-V\b", re.IGNORECASE),
    re.compile(r"\bPowerPC\b", re.IGNORECASE),
]

# Only these literal obsolete mechanisms are gated.  "tasklet" is deliberately
# NOT gated: tasklets are live in the baseline kernel.
OBSOLETE_RES = [
    re.compile(r"\bexecution\s+domains\b", re.IGNORECASE),
    re.compile(r"\bO\s*\(\s*1\s*\)\s+scheduler\b", re.IGNORECASE),
    re.compile(
        r"\b(?:ext2|ext3)\s*(?:/\s*ext3)?\s+(?:as|was|is|were|became|had\s+been)\s+"
        r"(?:the\s+)?default(?:\s+(?:file\s*system|filesystem))?\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\bdefault\s+(?:file\s*system|filesystem)\s+"
        r"(?:is|was|were|became|=|:)?\s*(?:ext2|ext3)\b",
        re.IGNORECASE,
    ),
]

# Publication rules: reader-facing text must not leak author-machine paths,
# workspace wording, or repository-internal tooling files.
LEAK_RES = [
    re.compile(r"(?<![A-Za-z0-9])[A-Za-z]:[\\/]"),
    re.compile(r"(?<![A-Za-z0-9-])linux-\d+\.\d+\b|linux-kernel-internals-\d+\.\d+", re.IGNORECASE),
    re.compile(r"\blocal\b(?:\s+\S+){0,4}\s+tree\b", re.IGNORECASE),
    re.compile(r"\bworkspace\b", re.IGNORECASE),
    re.compile(r"6\.18"),
]
CHAPTER_LEAK_RES = [
    re.compile(r"chapters\.json|concepts\.json|book\.json|validate\.py|check-mermaid\.mjs"),
]


def check_publication(text, include_tooling=False):
    """Return sorted distinct publication-leak tokens found in reader-facing text."""
    hits = set()
    for regex in LEAK_RES + (CHAPTER_LEAK_RES if include_tooling else []):
        hits.update(match.group(0) for match in regex.finditer(text))
    return sorted(hits)


INLINE_RE = re.compile(r"(?<!`)`([^`\n]+)`(?!`)")
LINK_RE = re.compile(r"\[[^\]\n]*\]\(([^)]+)\)")
SOURCE_EXT = (".c", ".h", ".S", ".rst")
STRUCT_TOKEN_RE = re.compile(r"^struct\s+([A-Za-z_][A-Za-z0-9_]*)$")
FUNC_TOKEN_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)\(\)$")

# Exact-line assertions apply only to explicit definition anchors such as
# "`struct folio` is defined at `include/linux/mm_types.h:396`" or
# "`blk_mq_run_hw_queue()` declared in `block/blk-mq.c:2345`".  A sentence
# boundary is not crossed, and call-site / body-line citations are exempt.
DEF_ANCHOR_RE = re.compile(
    r"`((?:struct\s+[A-Za-z_][A-Za-z0-9_]*)|[A-Za-z_][A-Za-z0-9_]*\(\))`"
    r"(?:[^`\n.]{0,24}?)\b(?:is\s+)?(?:defined|declared)\s+(?:at|in)\s+"
    r"`([A-Za-z0-9_./+-]+\.(?:c|h|S|rst)):(\d+)(?:-(\d+))?`"
)
DEF_WRAPPER_RE = re.compile(
    r"\b(?:SYSCALL_DEFINE\d|DEFINE_IDTENTRY\w*|SYM_CODE_START\w*|"
    r"SYM_FUNC_START\w*|EXPORT_SYMBOL\w*)\s*\("
)
DEF_ANCHOR_WINDOW = 3

# Conceptual-spine markers.  Anchors and owner markers are bold labels inside
# blockquotes; the spine itself is a level-2 section whose body holds one table
# row per registry concept id.
ANCHOR_LABEL_RE = re.compile(r"\*\*Concept anchor \((C\d+)\):\*\*")
OWNER_LABEL_RE = re.compile(r"\*\*Concept owner \((C\d+)\):\*\*")
H2_TITLE_RE = re.compile(r"^##[ \t]+(.+?)[ \t]*$")
TABLE_ROW_RE = re.compile(r"^[ \t]*\|")

_SYMBOL_CACHE = None
_CONCEPTS_CACHE = None
_BOOK_META_CACHE = None


def load_manifest():
    with MANIFEST_PATH.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def load_concepts():
    """Load and cache the parsed concept registry object from concepts.json."""
    global _CONCEPTS_CACHE
    if _CONCEPTS_CACHE is None:
        with CONCEPTS_PATH.open("r", encoding="utf-8") as handle:
            _CONCEPTS_CACHE = json.load(handle)
    return _CONCEPTS_CACHE


def line_records(text):
    """Return (text, start_offset, end_offset) for every line."""
    records = []
    offset = 0
    for raw in text.splitlines(keepends=True):
        records.append((raw.rstrip("\r\n"), offset, offset + len(raw)))
        offset += len(raw)
    return records


def blockquote_spans(records):
    """Map labelled blockquote paragraphs to their full character spans.

    Consecutive '>' lines form one paragraph; a blank '>' line or a new bold
    label starts a new paragraph.  The whole span is the exception unit.
    """
    spans = {"then": [], "since": []}
    since_label = durability_label()
    i = 0
    while i < len(records):
        stripped = records[i][0].lstrip()
        if not stripped.startswith(">"):
            i += 1
            continue
        first = stripped[1:].lstrip()
        kind = None
        if first.startswith("**Then and now:**"):
            kind = "then"
        elif first.startswith(since_label):
            kind = "since"
        start = records[i][1]
        last = i
        i += 1
        while i < len(records):
            candidate = records[i][0].lstrip()
            if not candidate.startswith(">"):
                break
            content = candidate[1:].lstrip()
            # Only a blank '>' line or a new labelled note starts a new
            # paragraph.  A wrapped line beginning with other bold text (e.g.
            # '> **EEVDF** replaced CFS, and i386 is gone') stays in this span.
            if not content or content.startswith(("**Then and now:**", since_label)):
                break
            last = i
            i += 1
        if kind:
            spans[kind].append((start, records[last][2]))
    return spans


def inside(pos, spans):
    return any(start <= pos < end for start, end in spans)


SYMBOL_CACHE_NAME = ".validate-symbol-cache.json"
_MAKEFILE_VERSION_RE = re.compile(
    r"^\s*(VERSION|PATCHLEVEL|SUBLEVEL|EXTRAVERSION)\s*=\s*(\S*)\s*(?:#.*)?$"
)


def _kernel_version(root):
    """Return the (VERSION, PATCHLEVEL, SUBLEVEL) triple from <root>/Makefile.

    A non-empty EXTRAVERSION is appended so trees sharing a version triple but
    differing in extra version do not share a symbol cache entry.
    """
    makefile = root / "Makefile"
    if not makefile.is_file():
        return None
    try:
        values = {}
        for line in makefile.read_text(encoding="utf-8", errors="replace").splitlines():
            match = _MAKEFILE_VERSION_RE.match(line)
            if match:
                values[match.group(1)] = match.group(2)
    except OSError:
        return None
    if all(key in values for key in ("VERSION", "PATCHLEVEL", "SUBLEVEL")):
        triple = (values["VERSION"], values["PATCHLEVEL"], values["SUBLEVEL"])
        extra = values.get("EXTRAVERSION", "")
        return triple + ((extra,) if extra else ())
    return None


def _scan_symbol_index(root):
    """Walk the kernel tree and collect 'struct NAME' and 'name()' tokens."""
    structs = set()
    funcs = set()
    struct_re = re.compile(rb"\bstruct\s+([A-Za-z_][A-Za-z0-9_]*)")
    func_re = re.compile(rb"\b([A-Za-z_][A-Za-z0-9_]*)\s*\(")
    for dirpath, _dirnames, filenames in os.walk(str(root)):
        for name in filenames:
            if not name.endswith((".c", ".h", ".S")):
                continue
            path = os.path.join(dirpath, name)
            try:
                with open(path, "rb") as handle:
                    data = handle.read()
            except OSError:
                continue
            structs.update(match.group(1) for match in struct_re.finditer(data))
            funcs.update(match.group(1) for match in func_re.finditer(data))
    return structs, funcs


def get_symbol_index():
    """Return a cached (structs, funcs) index for the current kernel root.

    The on-disk cache lives inside the kernel tree (never the book directory)
    and is keyed by the resolved root plus the Makefile version (including a
    non-empty EXTRAVERSION).
    """
    global _SYMBOL_CACHE
    if _SYMBOL_CACHE is not None:
        return _SYMBOL_CACHE
    if KERNEL_ROOT is None:
        return set(), set()

    root = KERNEL_ROOT.resolve()
    cache_key = json.dumps([str(root), _kernel_version(root)])
    cache_path = root / SYMBOL_CACHE_NAME

    if USE_CACHE and cache_path.is_file():
        try:
            with cache_path.open("r", encoding="utf-8") as handle:
                cached = json.load(handle)
            if (isinstance(cached, dict)
                    and cached.get("key") == cache_key
                    and isinstance(cached.get("structs"), list)
                    and isinstance(cached.get("funcs"), list)):
                _SYMBOL_CACHE = (
                    {name.encode("ascii") for name in cached["structs"]},
                    {name.encode("ascii") for name in cached["funcs"]},
                )
                return _SYMBOL_CACHE
        except (OSError, UnicodeError, ValueError):
            pass

    structs, funcs = _scan_symbol_index(root)
    _SYMBOL_CACHE = (structs, funcs)
    if USE_CACHE:
        tmp_path = root / ("%s.tmp.%d" % (SYMBOL_CACHE_NAME, os.getpid()))
        try:
            payload = {
                "key": cache_key,
                "structs": sorted(name.decode("ascii") for name in structs),
                "funcs": sorted(name.decode("ascii") for name in funcs),
            }
            with tmp_path.open("w", encoding="utf-8") as handle:
                json.dump(payload, handle)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(str(tmp_path), str(cache_path))
        except OSError:
            pass
        finally:
            try:
                tmp_path.unlink()
            except OSError:
                pass
    return _SYMBOL_CACHE


def definition_anchor_matches(source, symbol, start, end):
    """Return True if the cited line range plausibly defines `symbol`.

    Accepts a small window around the cited line for multi-line declarations,
    kernel definition macros (SYSCALL_DEFINE*, DEFINE_IDTENTRY*, ...), and
    kernel-doc blocks immediately preceding the definition.
    """
    is_struct = symbol.startswith("struct ")
    name = symbol.split()[-1].rstrip("()")
    pattern = (re.compile(r"\bstruct\s+" + re.escape(name) + r"\b") if is_struct
               else re.compile(r"\b" + re.escape(name) + r"\s*\("))
    lo = max(1, start - DEF_ANCHOR_WINDOW)
    hi = min(len(source), end + DEF_ANCHOR_WINDOW)
    window = "\n".join(source[lo - 1:hi])
    if pattern.search(window):
        return True
    if (not is_struct and DEF_WRAPPER_RE.search(window)
            and re.search(r"\b" + re.escape(name) + r"\b", window)):
        return True

    # A citation may point into the /** ... */ kernel-doc block that documents
    # the definition immediately following it.
    index = start - 1
    prefix = "\n".join(source[max(0, index - 20):index + 1])
    if "/**" in prefix or source[index].lstrip().startswith("*"):
        j = index
        while j < len(source) and "*/" not in source[j]:
            j += 1
        tail = "\n".join(source[j + 1:min(len(source), j + 8)])
        if pattern.search(tail):
            return True
    return False


def check_definition_anchors(text, root):
    """Return exact-line anchor failures for explicit definition citations."""
    failures = []
    line_cache = {}
    for match in DEF_ANCHOR_RE.finditer(text):
        symbol, rel, start_s, end_s = match.groups()
        start = int(start_s)
        end = int(end_s) if end_s else start
        source = line_cache.get(rel)
        if source is None:
            path = root / rel
            source = (path.read_text(encoding="utf-8", errors="replace").splitlines()
                      if path.is_file() else None)
            line_cache[rel] = source
        label = "%s at %s:%s" % (symbol, rel, start_s)
        if (source is None or start < 1 or end > len(source) or start > end
                or not definition_anchor_matches(source, symbol, start, end)):
            failures.append(label)
    return failures


def link_targets(text):
    """Return relative links whose path part ends in '.md' (fragments allowed)."""
    targets = []
    for match in LINK_RE.finditer(text):
        raw = match.group(1).strip()
        if not raw:
            continue
        target = raw.split()[0].lstrip("<").rstrip(">")
        if "://" in target or target.startswith("mailto:"):
            continue
        path_part = target.split("#", 1)[0]
        if path_part.lower().endswith(".md"):
            targets.append(target)
    return targets


# Heading slug rules mirrored from tools/pdf/src/headings.mjs so the validator
# flags fragment links that the PDF build would reject.
STRIP_SLUG_CHARS_RE = re.compile(r"[`.,:(){}]")
DISALLOWED_SLUG_RE = re.compile(r"[^a-z0-9_\-\s]")
SLUG_WHITESPACE_RE = re.compile(r"\s+")
SLUG_HYPHEN_RUN_RE = re.compile(r"-+")
EMPHASIS_UNDERSCORE_RE = re.compile(
    r"(^|[\s(\[{<])_([^_]+)_(?=$|[\s)\]}>.,:;!?])"
)
SLUG_FENCE_OPEN_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
SLUG_FENCE_CLOSE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})[ \t]*$")
SLUG_ATX_HEADING_RE = re.compile(r"^ {0,3}(#{1,6})[ \t]+(.+)$")
SLUG_SETEXT_UNDERLINE_RE = re.compile(r"^ {0,3}(=+|-+)[ \t]*$")
HEADING_NUMBER_RE = re.compile(r"^(\d+(?:\.\d+)*)\.?(?:[ \t]|$)")


def strip_inline_markup(raw):
    """Remove inline Markdown markup while keeping the wrapped text."""
    text = re.sub(r"`([^`]*)`", r"\1", raw)
    text = re.sub(r"\*\*([^*]+)\*\*", r"\1", text)
    text = re.sub(r"__([^_]+)__", r"\1", text)
    text = EMPHASIS_UNDERSCORE_RE.sub(r"\1\2", text)
    text = re.sub(r"\*([^*]+)\*", r"\1", text)
    text = re.sub(r"~~([^~]+)~~", r"\1", text)
    text = re.sub(r"`+", "", text)
    return text.strip()


def heading_slug(text):
    """Turn a raw heading into the slug used by the PDF anchor map."""
    slug = strip_inline_markup(text).lower()
    slug = STRIP_SLUG_CHARS_RE.sub("", slug)
    slug = DISALLOWED_SLUG_RE.sub("", slug)
    slug = SLUG_WHITESPACE_RE.sub("-", slug)
    return SLUG_HYPHEN_RUN_RE.sub("-", slug)


def heading_slugs(markdown):
    """Return the slugs of all H1-H4 headings, mirroring headings.mjs."""
    slugs = []
    lines = markdown.split("\n")
    fence = None
    index = 0
    while index < len(lines):
        line = lines[index]
        if fence is not None:
            close = SLUG_FENCE_CLOSE_RE.match(line)
            if (close is not None and close.group(1)[0] == fence[0]
                    and len(close.group(1)) >= fence[1]):
                fence = None
            index += 1
            continue
        opened = SLUG_FENCE_OPEN_RE.match(line)
        if opened is not None:
            fence = (opened.group(1)[0], len(opened.group(1)))
            index += 1
            continue
        atx = SLUG_ATX_HEADING_RE.match(line)
        if atx is not None:
            if len(atx.group(1)) <= 4:
                slugs.append(heading_slug(atx.group(2)))
            index += 1
            continue
        underline = SLUG_SETEXT_UNDERLINE_RE.match(line)
        if underline is not None and index > 0:
            previous = lines[index - 1]
            if (previous.strip() != "" and SLUG_ATX_HEADING_RE.match(previous) is None
                    and SLUG_FENCE_OPEN_RE.match(previous) is None
                    and SLUG_SETEXT_UNDERLINE_RE.match(previous) is None):
                level = 1 if underline.group(1)[0] == "=" else 2
                if level <= 4:
                    slugs.append(heading_slug(previous))
        index += 1
    return slugs


def fragment_targets(text):
    """Return (target, path_part, fragment) for relative Markdown links with fragments."""
    results = []
    for match in LINK_RE.finditer(text):
        raw = match.group(1).strip()
        if not raw:
            continue
        target = raw.split()[0].lstrip("<").rstrip(">")
        if "://" in target or target.startswith("mailto:") or "#" not in target:
            continue
        path_part, _, fragment = target.partition("#")
        if not fragment:
            continue
        if path_part and not path_part.lower().endswith(".md"):
            continue
        results.append((target, path_part, fragment))
    return results


def check_heading_structure(markdown, chapter_path=None):
    """Check heading depth, numbering and numbering continuity per chapter.

    Chapter headings follow ``## N.Y``, ``### N.Y.Z`` and ``#### N.Y.Z.W``.
    A heading must not skip a level, its number must have as many components as
    the heading level, H2 numbers must start with the chapter number, each
    child number must extend its parent number, and siblings must increment by
    one.  Violations break the PDF outline or fragment anchors silently, so they
    are reported with line numbers.
    """
    reasons = []
    chapter_number = None
    base_name = chapter_path.name if chapter_path is not None else ""
    if len(base_name) >= 2 and base_name[:2].isdigit():
        chapter_number = int(base_name[:2])
    lines = markdown.split("\n")
    fence = None
    stack = []
    last_sibling = {}
    for lineno, line in enumerate(lines, 1):
        if fence is not None:
            close = SLUG_FENCE_CLOSE_RE.match(line)
            if (close is not None and close.group(1)[0] == fence[0]
                    and len(close.group(1)) >= fence[1]):
                fence = None
            continue
        opened = SLUG_FENCE_OPEN_RE.match(line)
        if opened is not None:
            fence = (opened.group(1)[0], len(opened.group(1)))
            continue
        atx = SLUG_ATX_HEADING_RE.match(line)
        if atx is None:
            continue
        level = len(atx.group(1))
        title = atx.group(2)
        if level == 1:
            stack = []
            last_sibling = {}
            continue
        while stack and stack[-1][0] >= level:
            stack.pop()
        parent = stack[-1] if stack else None
        if level > 4:
            reasons.append("headings: line %d level %d exceeds the H4 limit" % (lineno, level))
            continue
        if parent is not None and level > parent[0] + 1:
            reasons.append(
                "headings: line %d skips from level %d to level %d"
                % (lineno, parent[0], level)
            )
        match = HEADING_NUMBER_RE.match(title)
        number = None
        if match is None:
            reasons.append(
                "headings: line %d level-%d heading has no number: %s"
                % (lineno, level, title.strip()[:60])
            )
        else:
            number = match.group(1)
            parts = number.split(".")
            if len(parts) != level:
                reasons.append(
                    "headings: line %d level-%d heading number %s must have %d components"
                    % (lineno, level, number, level)
                )
            if (level == 2 and chapter_number is not None
                    and int(parts[0]) != chapter_number):
                reasons.append(
                    "headings: line %d heading %s does not start with chapter %d"
                    % (lineno, number, chapter_number)
                )
            if (parent is not None and parent[0] >= 2 and parent[1] is not None
                    and not number.startswith(parent[1] + ".")):
                reasons.append(
                    "headings: line %d heading %s is not nested under %s"
                    % (lineno, number, parent[1])
                )
            key = (tuple(item[1] for item in stack), level)
            previous = last_sibling.get(key)
            if previous is not None:
                prev_parts = previous.split(".")
                if (prev_parts[:-1] == parts[:-1]
                        and prev_parts[-1].isdigit() and parts[-1].isdigit()
                        and int(parts[-1]) != int(prev_parts[-1]) + 1):
                    reasons.append(
                        "headings: line %d heading %s follows %s without incrementing by one"
                        % (lineno, number, previous)
                    )
            last_sibling[key] = number
        stack.append((level, number))
    return reasons


def check_fragment_links(text, source_path, md_files, cache):
    """Return unresolved '#fragment' failures for links into book Markdown files."""
    failures = []
    for _target, path_part, fragment in fragment_targets(text):
        if path_part == "":
            target_path = source_path
        else:
            target_path = (source_path.parent / path_part).resolve()
            if target_path.name not in md_files or not target_path.is_file():
                # Missing targets are reported by the link check; non-book
                # Markdown files outside the book are out of scope.
                continue
        key = target_path.resolve()
        if key not in cache:
            cache[key] = set(heading_slugs(key.read_text(encoding="utf-8", errors="replace")))
        if fragment not in cache[key]:
            failures.append("%s#%s" % (path_part or source_path.name, fragment))
    return failures


def _anchor_blocks(lines):
    """Yield (concept_id, block_text) for each Concept anchor blockquote.

    A labelled blockquote runs from its anchor line through the following
    consecutive '>' lines, stopping at a blank line, ordinary text, or the
    next labelled anchor/owner marker.
    """
    index = 0
    while index < len(lines):
        match = ANCHOR_LABEL_RE.search(lines[index])
        if match and lines[index].lstrip().startswith(">"):
            block = [lines[index]]
            cursor = index + 1
            while cursor < len(lines) and lines[cursor].lstrip().startswith(">"):
                if ANCHOR_LABEL_RE.search(lines[cursor]) or OWNER_LABEL_RE.search(lines[cursor]):
                    break
                block.append(lines[cursor])
                cursor += 1
            yield match.group(1), "\n".join(block)
            index = cursor
        else:
            index += 1


def check_concept_spine(text, path, concepts, manifest):
    """Mechanical checks for the conceptual spine, anchors, owners and links.

    ``concepts`` is the parsed registry object (with a ``concepts`` list) and
    ``manifest`` is the already-loaded chapter manifest, available for any
    chapter-name validation.  The five rules are applied in the order below.
    """
    reasons = []
    concept_list = concepts["concepts"]
    by_id = {concept["id"]: concept for concept in concept_list}
    lines = text.splitlines()
    is_arch = path.name == "01-architecture-overview.md"

    # Rule 1: chapter 01 needs a level-2 'conceptual spine' section containing
    # at least one table row for every registry concept id.
    if is_arch:
        start = None
        end = len(lines)
        for index, line in enumerate(lines):
            title = H2_TITLE_RE.match(line)
            if not title:
                continue
            if start is None:
                if "conceptual spine" in title.group(1).lower():
                    start = index + 1
            else:
                end = index
                break
        if start is None:
            reasons.append(
                "concept spine: 01-architecture-overview.md missing level-2 "
                "'conceptual spine' heading"
            )
        else:
            section_lines = lines[start:end]
            for cid in sorted(by_id):
                rows = [
                    row for row in section_lines
                    if TABLE_ROW_RE.match(row) and re.search(r"\b%s\b" % re.escape(cid), row)
                ]
                if not rows:
                    reasons.append(
                        "concept spine: 01-architecture-overview.md missing table row for %s"
                        % cid
                    )
                    continue
                concept = by_id[cid]
                for row in rows:
                    cells = [cell.strip() for cell in row.strip().strip("|").split("|")]
                    if len(cells) < 3 or cells[0] != cid:
                        continue
                    if concept["owner"] not in cells[2]:
                        reasons.append(
                            "concept spine: %s owner column must name %s"
                            % (cid, concept["owner"])
                        )
                    if len(cells) < 4:
                        continue
                    listed = set(re.findall(r"[A-Za-z0-9][A-Za-z0-9._-]*\.md", cells[3]))
                    expected = set(concept["consumers"])
                    if listed != expected:
                        missing = sorted(expected - listed)
                        extra = sorted(listed - expected)
                        reasons.append(
                            "concept spine: %s consumers mismatch (missing: %s; extra: %s)"
                            % (cid, ", ".join(missing) or "none", ", ".join(extra) or "none")
                        )

    # Rule 2: every other chapter's Concept anchor blockquote must link to
    # that concept's owner.
    if not is_arch:
        for cid, block_text in _anchor_blocks(lines):
            concept = by_id.get(cid)
            if concept is None:
                continue
            owner = concept["owner"]
            block_targets = [
                os.path.basename(target.split("#", 1)[0])
                for target in link_targets(block_text)
            ]
            if owner not in block_targets:
                reasons.append(
                    "concept anchor: %s owner link must target %s" % (cid, owner)
                )

    # Rule 3: a chapter listed as a consumer must link to that concept's owner.
    chapter_targets = [
        os.path.basename(target.split("#", 1)[0]) for target in link_targets(text)
    ]
    for concept in concept_list:
        if path.name in concept["consumers"]:
            owner = concept["owner"]
            if owner not in chapter_targets:
                reasons.append(
                    "concept consumer: %s must link to owner %s"
                    % (concept["id"], owner)
                )

    # Rule 4: an owner chapter must not carry an anchor for its own concept.
    own_anchors = set()
    for line in lines:
        for match in ANCHOR_LABEL_RE.finditer(line):
            own_anchors.add(match.group(1))
    for concept in concept_list:
        if path.name == concept["owner"] and concept["id"] in own_anchors:
            reasons.append(
                "concept owner: %s owner chapter must not carry its own anchor"
                % concept["id"]
            )

    # Rule 5: a Concept owner marker may only appear in its owner chapter.
    for line in lines:
        for match in OWNER_LABEL_RE.finditer(line):
            concept = by_id.get(match.group(1))
            if concept is None:
                continue
            if path.name != concept["owner"]:
                reasons.append(
                    "concept owner: %s marker belongs in %s"
                    % (match.group(1), concept["owner"])
                )

    return reasons


def mermaid_fence_count(records):
    opened = 0
    closed = 0
    in_fence = False
    is_mermaid = False
    for record in records:
        stripped = record[0].strip()
        if not in_fence:
            if stripped.startswith("```"):
                in_fence = True
                is_mermaid = stripped.startswith("```mermaid")
                if is_mermaid:
                    opened += 1
        elif stripped.startswith("```"):
            in_fence = False
            if is_mermaid:
                closed += 1
    return opened, closed, in_fence


def needs_durability(chapter):
    if chapter is None:
        return False
    filename = chapter.get("file", "")
    return (
        chapter.get("number") in DURABILITY_NUMBERS
        or filename[:2] in DURABILITY_PREFIXES
    )


def validate_chapter(path, manifest, fixture=False):
    """Return (list_of_reasons, counts) for one chapter document."""
    text = path.read_text(encoding="utf-8", errors="replace")
    records = line_records(text)
    spans = blockquote_spans(records)
    reasons = []
    counts = {"words": len(text.split()), "mermaid": 0, "links": 0, "paths": 0, "symbols": 0}

    stamps = {record[0].strip() for record in records}
    stamp = stamp_line()
    if stamp not in stamps:
        reasons.append("stamp: missing exact line '%s'" % stamp)

    reasons.extend(check_heading_structure(text, path))

    if not fixture and not (WORD_MIN <= counts["words"] <= WORD_MAX):
        reasons.append(
            "words: count %d outside %d-%d" % (counts["words"], WORD_MIN, WORD_MAX)
        )

    opened, closed, still_open = mermaid_fence_count(records)
    counts["mermaid"] = opened
    if opened == 0 or opened != closed or still_open:
        reasons.append(
            "mermaid: expected at least one balanced ```mermaid block "
            "(open=%d, closed=%d)" % (opened, closed)
        )

    manifest_files = {entry["file"] for entry in manifest}
    bad_links = []
    for target in link_targets(text):
        counts["links"] += 1
        name = os.path.basename(target.split("#", 1)[0])
        if name not in manifest_files:
            bad_links.append(target)
    if bad_links:
        reasons.append("links: target(s) not in manifest: %s" % ", ".join(sorted(set(bad_links))))

    bad_fragments = check_fragment_links(
        text, path, manifest_files | {"README.md"}, {}
    )
    if bad_fragments:
        reasons.append(
            "links: unresolved fragment(s): %s"
            % ", ".join(sorted(set(bad_fragments)))
        )

    bad_paths = []
    bad_symbols = []
    tokens = [match.group(1) for match in INLINE_RE.finditer(text)]
    path_tokens = []
    symbol_tokens = []
    for token in tokens:
        stripped = token.strip()
        if "/" in stripped and stripped.endswith(SOURCE_EXT):
            path_tokens.append(stripped)
        if STRUCT_TOKEN_RE.match(stripped) or FUNC_TOKEN_RE.match(stripped):
            symbol_tokens.append(stripped)

    if KERNEL_ROOT is None:
        path_tokens = []
        symbol_tokens = []

    for token in path_tokens:
        counts["paths"] += 1
        if not (KERNEL_ROOT / token).exists():
            bad_paths.append(token)
    if bad_paths:
        reasons.append("paths: not found in kernel tree: %s" % ", ".join(sorted(set(bad_paths))))

    if symbol_tokens:
        structs, funcs = get_symbol_index()
        for token in symbol_tokens:
            counts["symbols"] += 1
            match = STRUCT_TOKEN_RE.match(token)
            if match:
                found = match.group(1).encode("ascii") in structs
            else:
                found = FUNC_TOKEN_RE.match(token).group(1).encode("ascii") in funcs
            if not found:
                bad_symbols.append(token)
    if bad_symbols:
        reasons.append("symbols: unresolved: %s" % ", ".join(sorted(set(bad_symbols))))

    bad_anchors = []
    if KERNEL_ROOT is not None:
        bad_anchors = check_definition_anchors(text, KERNEL_ROOT)
    if bad_anchors:
        reasons.append(
            "definition anchor: symbol absent at cited line: %s"
            % ", ".join(sorted(set(bad_anchors)))
        )

    forbidden_hits = []
    for regex in FORBIDDEN_RES:
        for match in regex.finditer(text):
            if not inside(match.start(), spans["then"]):
                forbidden_hits.append(match.group(0))
    if forbidden_hits:
        reasons.append("forbidden term: %s" % ", ".join(sorted(set(forbidden_hits))))

    obsolete_hits = []
    for regex in OBSOLETE_RES:
        for match in regex.finditer(text):
            if not inside(match.start(), spans["then"]):
                obsolete_hits.append(match.group(0))
    if obsolete_hits:
        reasons.append("obsolete mechanism: %s" % ", ".join(sorted(set(obsolete_hits))))

    lines = text.splitlines()
    config_failures = []
    for keyword_re, symbols in CONFIG_MAP:
        if not keyword_re.search(text):
            continue
        satisfied = False
        for symbol in symbols:
            token = "`%s`" % symbol
            if token not in text:
                continue
            for index, line in enumerate(lines):
                if token not in line:
                    continue
                window = line
                if index + 1 < len(lines):
                    window += "\n" + lines[index + 1]
                if CONFIG_STATE_RE.search(window):
                    satisfied = True
                    break
            if satisfied:
                break
        if not satisfied:
            config_failures.append(
                "%s -> %s" % (keyword_re.pattern, " or ".join(symbols))
            )
    if config_failures:
        reasons.append(
            "config label: missing backticked symbol with x86_64_defconfig default state: %s"
            % "; ".join(config_failures)
        )

    if not fixture:
        chapter = next((entry for entry in manifest if entry["file"] == path.name), None)
        if needs_durability(chapter) and not spans["since"]:
            reasons.append("durability: missing '> %s' blockquote paragraph" % durability_label())

    reasons.extend(check_concept_spine(text, path, load_concepts(), manifest))

    leak_hits = check_publication(text, include_tooling=True)
    if leak_hits:
        reasons.append("publication: %s" % ", ".join(leak_hits))
    return reasons, counts


def check_readme(path, manifest_files, total_words=None):
    if not path.is_file():
        return ["README.md: file missing"]
    text = path.read_text(encoding="utf-8", errors="replace")
    reasons = []
    stamps = {line.strip() for line in text.splitlines()}
    stamp = stamp_line()
    if stamp not in stamps:
        reasons.append("stamp: missing exact line '%s'" % stamp)
    targets = set()
    for target in link_targets(text):
        targets.add(os.path.basename(target.split("#", 1)[0]))
    missing = [name for name in manifest_files if name not in targets]
    if missing:
        reasons.append("links: README.md missing link(s) to: %s" % ", ".join(missing))
    bad_fragments = check_fragment_links(
        text, path, set(manifest_files) | {"README.md"}, {}
    )
    if bad_fragments:
        reasons.append(
            "links: unresolved fragment(s): %s"
            % ", ".join(sorted(set(bad_fragments)))
        )
    lines = text.splitlines()
    expected_h1 = "# %s" % load_book_meta()["title"]
    if (lines[0].rstrip() if lines else "") != expected_h1:
        reasons.append("title: first line must be '%s'" % expected_h1)
    if total_words is not None:
        match = re.search(
            r"Final inventory:\s*(\d+)\s+root Markdown files\s*\(\s*(\d+)\s+chapters"
            r"\s+plus\s+this\s+README\s*\)\.\s*Total chapter word count:\s*([\d,]+)",
            text,
        )
        if match is None:
            reasons.append("inventory: README.md missing the final inventory sentence")
        else:
            declared_files = int(match.group(1))
            declared_chapters = int(match.group(2))
            declared_words = int(match.group(3).replace(",", ""))
            actual_files = len(list(path.parent.glob("*.md")))
            if declared_files != actual_files or declared_chapters != len(manifest_files):
                reasons.append(
                    "inventory: README.md declares %d root files / %d chapters, actual %d / %d"
                    % (declared_files, declared_chapters, actual_files, len(manifest_files))
                )
            if declared_words != total_words:
                reasons.append(
                    "inventory: README.md declares %d chapter words, actual %d"
                    % (declared_words, total_words)
                )
    leak_hits = check_publication(text)
    if leak_hits:
        reasons.append("publication: %s" % ", ".join(leak_hits))
    return reasons


def format_pass(name, counts):
    source = "checked" if KERNEL_ROOT is not None else "skipped"
    return "PASS %s words=%d mermaid=%d links=%d paths=%d symbols=%d source=%s" % (
        name, counts["words"], counts["mermaid"], counts["links"],
        counts["paths"], counts["symbols"], source)


def print_fail(name, reasons):
    print("FAIL %s" % name)
    for reason in reasons:
        print("  %s" % reason)


def run_mermaid_check(paths):
    """Run the optional Mermaid syntax checker over the given chapter files.

    Returns (failures_by_file_name, error_reason).  The checker lives in the
    repository's PDF tooling and parses each ```mermaid fence with the real
    Mermaid parser in headless Chrome; it is opt-in because it needs a
    JavaScript runtime plus the PDF tool's dependencies.
    """
    checker = SCRIPT_DIR.parent.parent / "tools" / "pdf" / "check-mermaid.mjs"
    if not checker.is_file():
        return {}, "mermaid check: checker not found: %s" % checker
    runner = shutil.which("bun") or shutil.which("node")
    if runner is None:
        return {}, "mermaid check: neither bun nor node found on PATH"
    proc = subprocess.run(
        [runner, str(checker)] + [str(path) for path in paths],
        capture_output=True,
        text=True,
    )
    failures = {}
    for line in (proc.stderr or "").splitlines():
        if not line.startswith("FAIL "):
            continue
        location, _, message = line[5:].partition(": ")
        file_part, _, rest = location.rpartition(":")
        name = os.path.basename(file_part)
        failures.setdefault(name, []).append(
            "mermaid syntax: %s:%s: %s" % (name, rest, message)
        )
    if proc.returncode != 0 and not failures:
        return {}, "mermaid check failed: %s" % (proc.stderr or proc.stdout).strip()
    return failures, None


def run_all(manifest, check_mermaid=False):
    manifest_files = [entry["file"] for entry in manifest]
    failures = []
    total_words = 0

    for entry in manifest:
        name = entry["file"]
        path = OUTPUT_ROOT / name
        if not path.is_file():
            failures.append((name, ["chapter file missing: %s" % name]))
            continue
        reasons, counts = validate_chapter(path, manifest, fixture=False)
        total_words += counts["words"]
        if reasons:
            failures.append((name, reasons))
        else:
            print(format_pass(name, counts))

    if check_mermaid:
        targets = [OUTPUT_ROOT / name for name in manifest_files if (OUTPUT_ROOT / name).is_file()]
        mermaid_failures, mermaid_error = run_mermaid_check(targets)
        if mermaid_error:
            failures.append(("--all", [mermaid_error]))
        else:
            for name, reasons in mermaid_failures.items():
                failures.append((name, reasons))

    readme_reasons = check_readme(
        OUTPUT_ROOT / "README.md", manifest_files, total_words=total_words
    )
    if readme_reasons:
        failures.append(("README.md", readme_reasons))
    else:
        print("PASS README.md")

    stray = sorted(
        path.name
        for path in OUTPUT_ROOT.glob("*.md")
        if path.name != "README.md" and path.name not in manifest_files
    )
    if stray:
        failures.append(("--all", ["stray chapter file(s) in output root: %s" % ", ".join(stray)]))

    if not (TOTAL_MIN <= total_words <= TOTAL_MAX):
        failures.append(
            ("--all", ["chapter word total %d outside %d-%d" % (total_words, TOTAL_MIN, TOTAL_MAX)])
        )

    for name, reasons in failures:
        print_fail(name, reasons)
    if failures:
        return 1

    source = "checked" if KERNEL_ROOT is not None else "skipped"
    print("PASS --all chapters=%d words=%d source=%s" % (len(manifest), total_words, source))
    return 0


def main(argv=None):
    global KERNEL_ROOT, USE_CACHE
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--fixture", metavar="FILE", help="validate a fixture (words/durability relaxed)")
    mode.add_argument("--all", action="store_true", help="validate all manifest chapters and README")
    parser.add_argument("--mermaid", action="store_true",
                        help="also parse every ```mermaid fence with the real Mermaid parser "
                             "(requires bun or node plus the PDF tool's dependencies)")
    parser.add_argument("--no-cache", action="store_true",
                        help="ignore and do not write the on-disk symbol-index cache")
    parser.add_argument("--kernel-root", metavar="DIR",
                        help="Linux source tree for path and symbol checks "
                             "(env KERNEL_ROOT); omitted skips those checks")
    parser.add_argument("chapter", nargs="?", help="chapter file to validate")
    args = parser.parse_args(argv)
    USE_CACHE = not args.no_cache

    try:
        load_book_meta()
        durability_label()
    except ValueError as exc:
        print_fail("book.json", [str(exc)])
        return 1

    raw_kernel_root = args.kernel_root or os.environ.get("KERNEL_ROOT")
    if raw_kernel_root:
        candidate = Path(raw_kernel_root)
        if not candidate.is_dir():
            print_fail("--kernel-root", ["not a directory: %s" % raw_kernel_root])
            return 1
        KERNEL_ROOT = candidate

    manifest = load_manifest()

    if args.all:
        return run_all(manifest, check_mermaid=args.mermaid)

    target = args.fixture if args.fixture is not None else args.chapter
    if not target:
        parser.error("provide a chapter file, --fixture FILE, or --all")

    path = Path(target)
    if not path.is_file():
        print_fail(target, ["file not found: %s" % target])
        return 1

    reasons, counts = validate_chapter(path, manifest, fixture=args.fixture is not None)
    if args.mermaid and args.fixture is None:
        mermaid_failures, mermaid_error = run_mermaid_check([path])
        if mermaid_error:
            reasons.append(mermaid_error)
        else:
            reasons.extend(mermaid_failures.get(path.name, []))
    if reasons:
        print_fail(target, reasons)
        return 1
    print(format_pass(target, counts))
    return 0


if __name__ == "__main__":
    sys.exit(main())
