#!/usr/bin/env python3
"""Unit tests for validator checks that --fixture mode relaxes."""

import contextlib
import io
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import validate

NEUTRAL_SENTENCE = (
    "The kernel maintains state across processors with careful ordering "
    "and explicit synchronization between concurrent threads of execution."
)


def chapter_text(since_label=None):
    """Build a full-length chapter 04 document with an optional Since label."""
    lines = [
        "# Chapter 4: Processes and Threads",
        "",
        "Validated against: Linux 7.4 (x86_64)",
        "",
    ]
    if since_label is not None:
        lines.append("> %s Forward-looking note for the baseline." % since_label)
        lines.append("")
    lines.extend(["```mermaid", "flowchart LR", "  A --> B", "```", ""])
    lines.append(" ".join([NEUTRAL_SENTENCE] * 600))
    lines.append("")
    return "\n".join(lines)


class ValidatorUnitTests(unittest.TestCase):
    def setUp(self):
        self._meta = validate._BOOK_META_CACHE
        self._root = validate.KERNEL_ROOT
        self._meta_path = validate.BOOK_META_PATH
        self._cache = validate._SYMBOL_CACHE
        self._use_cache = validate.USE_CACHE
        validate._BOOK_META_CACHE = None
        validate.KERNEL_ROOT = None
        validate._SYMBOL_CACHE = None
        validate.USE_CACHE = False

    def tearDown(self):
        validate._BOOK_META_CACHE = self._meta
        validate.KERNEL_ROOT = self._root
        validate.BOOK_META_PATH = self._meta_path
        validate._SYMBOL_CACHE = self._cache
        validate.USE_CACHE = self._use_cache

    def test_durability_label_derived_from_covers(self):
        self.assertEqual(validate.durability_label(), "**Since 7.4:**")
        validate._BOOK_META_CACHE = {"title": "T", "covers": "Linux 8.1 (x86_64)"}
        self.assertEqual(validate.durability_label(), "**Since 8.1:**")

    def test_durability_label_rejects_malformed_covers(self):
        for covers in ("Linux (x86_64)", "No version here"):
            with self.subTest(covers=covers):
                validate._BOOK_META_CACHE = {"title": "T", "covers": covers}
                with self.assertRaisesRegex(ValueError, "durability label from 'covers'"):
                    validate.durability_label()

    def test_main_rejects_malformed_covers(self):
        with tempfile.TemporaryDirectory() as tmp:
            meta = Path(tmp) / "book.json"
            meta.write_text('{"title": "T", "covers": "Linux (x86_64)"}', encoding="utf-8")
            validate.BOOK_META_PATH = meta
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                result = validate.main(["--all"])
            self.assertEqual(result, 1)
            self.assertIn("durability label from 'covers'", out.getvalue())

    def test_durability_chapter_requires_since_label(self):
        manifest = validate.load_manifest()
        expected = "durability: missing '> **Since 7.4:**' blockquote paragraph"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "04-processes-and-threads.md"

            path.write_text(chapter_text("**Since 7.4:**"), encoding="utf-8")
            reasons, _ = validate.validate_chapter(path, manifest, fixture=False)
            self.assertFalse([r for r in reasons if r.startswith("durability:")], reasons)

            path.write_text(chapter_text(None), encoding="utf-8")
            reasons, _ = validate.validate_chapter(path, manifest, fixture=False)
            self.assertIn(expected, reasons)

            path.write_text(chapter_text("**Since 6.18:**"), encoding="utf-8")
            reasons, _ = validate.validate_chapter(path, manifest, fixture=False)
            self.assertIn(expected, reasons)

    def _anchor_chapter(self, tmp, statement):
        path = Path(tmp) / "04-processes-and-threads.md"
        path.write_text(chapter_text("**Since 7.4:**") + statement + "\n", encoding="utf-8")
        reasons, _ = validate.validate_chapter(path, validate.load_manifest(), fixture=False)
        return [reason for reason in reasons if reason.startswith("definition anchor:")]

    def test_definition_anchor_accepts_exact_and_exempt_citations(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "kernel"
            header = root / "include/linux/sample.h"
            header.parent.mkdir(parents=True)
            header.write_text(
                "/**\n * struct sample_doc - documented struct\n */\n"
                "struct sample_doc {\n\tint field;\n};\n\n"
                "void sample_func(void)\n{\n}\n",
                encoding="utf-8",
            )
            validate.KERNEL_ROOT = root
            for statement in (
                "`struct sample_doc` is defined at `include/linux/sample.h:5`.",
                "`struct sample_doc` is defined at `include/linux/sample.h:2`.",
                "`sample_func()` is defined at `include/linux/sample.h:8`.",
                "`sample_func()` declared in `include/linux/sample.h:8-10`.",
                "`sample_func()` at `include/linux/sample.h:20` calls it.",
                "`struct sample_doc`. The enumerators are defined at `include/linux/sample.h:20`.",
            ):
                with self.subTest(statement=statement):
                    self.assertEqual(self._anchor_chapter(tmp, statement), [], statement)

    def test_definition_anchor_rejects_stale_line_and_missing_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "kernel"
            header = root / "include/linux/sample.h"
            header.parent.mkdir(parents=True)
            header.write_text(
                "struct sample_doc {\n\tint field;\n};\n\n"
                "void sample_func(void)\n{\n}\n",
                encoding="utf-8",
            )
            validate.KERNEL_ROOT = root
            for statement, expected in (
                ("`struct sample_doc` is defined at `include/linux/sample.h:10`.",
                 "struct sample_doc at include/linux/sample.h:10"),
                ("`sample_func()` is defined at `include/linux/sample.h:10`.",
                 "sample_func() at include/linux/sample.h:10"),
                ("`sample_func()` is defined at `include/linux/missing.c:1`.",
                 "sample_func() at include/linux/missing.c:1"),
            ):
                with self.subTest(statement=statement):
                    reasons = self._anchor_chapter(tmp, statement)
                    self.assertEqual(len(reasons), 1, reasons)
                    self.assertIn(expected, reasons[0])


if __name__ == "__main__":
    unittest.main()
