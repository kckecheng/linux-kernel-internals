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
        validate._BOOK_META_CACHE = None
        validate.KERNEL_ROOT = None

    def tearDown(self):
        validate._BOOK_META_CACHE = self._meta
        validate.KERNEL_ROOT = self._root
        validate.BOOK_META_PATH = self._meta_path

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


if __name__ == "__main__":
    unittest.main()
