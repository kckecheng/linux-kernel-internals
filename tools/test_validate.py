#!/usr/bin/env python3
"""Unit tests for validator checks that --fixture mode relaxes."""

import contextlib
import io
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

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

    def test_mermaid_checker_resolves_inside_pdf_tooling(self):
        with mock.patch("validate.subprocess.run") as run:
            run.return_value = subprocess.CompletedProcess([], 0, "", "")
            failures, error = validate.run_mermaid_check([validate.OUTPUT_ROOT / "README.md"])
        self.assertIsNone(error)
        self.assertEqual(failures, {})
        checker = Path(run.call_args.args[0][1])
        self.assertEqual(checker.name, "check-mermaid.mjs")
        self.assertTrue(checker.is_file(), checker)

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


FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"

# (fixture path, expect_pass, reason substrings that must all appear)
FIXTURE_CASES = [
    ("concept-spine-valid.md", True, ()),
    ("stamp-valid.md", True, ()),
    ("url-valid.md", True, ()),
    ("concept-spine-invalid.md", False,
     ("concept anchor: C1 owner link must target 06-system-calls-and-entry.md",)),
    ("concept-owner-invalid.md", False,
     ("concept owner: C1 marker belongs in 06-system-calls-and-entry.md",)),
    ("leak-invalid.md", False,
     ("publication: D:/", "chapters.json", "workspace")),
    ("version-invalid.md", False, ("publication: 6.18",)),
    ("rule1-invalid/01-architecture-overview.md", False,
     ("concept spine: 01-architecture-overview.md missing table row for C2",)),
    ("rule3-invalid/03-boot-and-initialization.md", False,
     ("concept consumer: C1 must link to owner 06-system-calls-and-entry.md",)),
    ("rule4-invalid/06-system-calls-and-entry.md", False,
     ("concept owner: C1 owner chapter must not carry its own anchor",)),
]


class FixtureAndLinkTests(unittest.TestCase):
    def setUp(self):
        ValidatorUnitTests.setUp(self)

    def tearDown(self):
        ValidatorUnitTests.tearDown(self)

    def test_all_fixtures_match_expectations(self):
        for rel, expect_pass, needles in FIXTURE_CASES:
            path = FIXTURES_DIR / rel
            with self.subTest(fixture=rel):
                self.assertTrue(path.is_file(), path)
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    result = validate.main(["--fixture", str(path)])
                text = out.getvalue()
                self.assertEqual(result, 0 if expect_pass else 1, text)
                for needle in needles:
                    self.assertIn(needle, text)

    def _spine_chapter(self, tmp, consumers="", owner="06-system-calls-and-entry.md"):
        rows = [
            "# Chapter 1: Architecture overview",
            "",
            "Validated against: Linux 7.4 (x86_64)",
            "",
            "## 1.16 The conceptual spine",
            "",
            "| ID | Invariant | Owner chapter | Consumers |",
            "| --- | --- | --- | --- |",
            "| C1 | Privilege separates user and kernel execution | %s | %s |"
            % (owner, consumers),
        ]
        path = Path(tmp) / "01-architecture-overview.md"
        path.write_text("\n".join(rows) + "\n", encoding="utf-8")
        return path

    def test_concept_spine_compares_consumer_column_to_registry(self):
        manifest = validate.load_manifest()
        concepts = validate.load_concepts()
        expected = ", ".join(concepts["concepts"][0]["consumers"])
        with tempfile.TemporaryDirectory() as tmp:
            path = self._spine_chapter(tmp, consumers=expected)
            reasons, _ = validate.validate_chapter(path, manifest, fixture=True)
            self.assertFalse(
                [r for r in reasons if "consumers mismatch" in r], reasons
            )

            path = self._spine_chapter(tmp, consumers="05-scheduling.md")
            reasons, _ = validate.validate_chapter(path, manifest, fixture=True)
            mismatch = [r for r in reasons if "C1 consumers mismatch" in r]
            self.assertEqual(len(mismatch), 1, reasons)
            self.assertIn("05-scheduling.md", mismatch[0])

    def test_heading_slug_rules_match_pdf_tooling(self):
        self.assertEqual(
            validate.heading_slug("1.16 The `conceptual`: spine (draft)"),
            "116-the-conceptual-spine-draft",
        )
        self.assertEqual(
            validate.heading_slugs(
                "# Title\n## 1.1 A Section\n```mermaid\n## Not a heading\n```\n### 1.1.1 Deep\n"
            ),
            ["title", "11-a-section", "111-deep"],
        )

    def test_fragment_links_are_validated(self):
        manifest = validate.load_manifest()
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "05-scheduling.md"
            target.write_text("# Chapter 5: Scheduling\n## 5.1 Real Heading\n", encoding="utf-8")
            path = Path(tmp) / "04-processes-and-threads.md"

            good = chapter_text("**Since 7.4:**") + (
                "See [scheduling](05-scheduling.md#51-real-heading) and "
                "[local](#chapter-4-processes-and-threads).\n"
            )
            path.write_text(good, encoding="utf-8")
            reasons, _ = validate.validate_chapter(
                path, manifest, fixture=False
            )
            self.assertFalse(
                [r for r in reasons if r.startswith("links:")], reasons
            )

            bad = chapter_text("**Since 7.4:**") + (
                "See [scheduling](05-scheduling.md#no-such-heading) and "
                "[local](#no-such-section).\n"
            )
            path.write_text(bad, encoding="utf-8")
            reasons, _ = validate.validate_chapter(path, manifest, fixture=False)
            link_reasons = [r for r in reasons if r.startswith("links:")]
            self.assertEqual(len(link_reasons), 1, reasons)
            self.assertIn("05-scheduling.md#no-such-heading", link_reasons[0])
            self.assertIn("04-processes-and-threads.md#no-such-section", link_reasons[0])

    def test_heading_structure_rules(self):
        manifest = validate.load_manifest()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "04-processes-and-threads.md"
            good = chapter_text() + "## 4.1 Intro\n### 4.1.1 Detail\n#### 4.1.1.1 Deep\n"
            path.write_text(good, encoding="utf-8")
            reasons, _ = validate.validate_chapter(path, manifest, fixture=True)
            self.assertFalse([r for r in reasons if r.startswith("headings:")], reasons)

            skipped = good + "## 4.2 Next\n#### 4.2.1 Wrong level\n"
            path.write_text(skipped, encoding="utf-8")
            reasons, _ = validate.validate_chapter(path, manifest, fixture=True)
            heading = [r for r in reasons if r.startswith("headings:")]
            self.assertTrue(
                any("skips from level 2 to level 4" in r for r in heading), reasons
            )
            self.assertTrue(
                any("4.2.1 must have 4 components" in r for r in heading), reasons
            )

            gap = good + "## 4.2 Next\n### 4.2.1 A\n### 4.2.3 B\n"
            path.write_text(gap, encoding="utf-8")
            reasons, _ = validate.validate_chapter(path, manifest, fixture=True)
            self.assertTrue(
                any("follows 4.2.1 without incrementing by one" in r for r in reasons),
                reasons,
            )

    def test_readme_inventory_and_fragments_are_checked(self):
        manifest_files = validate.load_manifest()
        names = [entry["file"] for entry in manifest_files]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in names:
                content = "Validated against: Linux 7.4 (x86_64)\n"
                if name == "01-architecture-overview.md":
                    content += "## 1.16 The conceptual spine\n"
                (root / name).write_text(content, encoding="utf-8")
            readme = root / "README.md"
            body = [
                "# %s" % validate.load_book_meta()["title"],
                validate.stamp_line(),
                "[Validation](#validation)",
                "## Validation",
                "[spine](01-architecture-overview.md#116-the-conceptual-spine)",
                " ".join("[c](%s)" % name for name in names),
                "Final inventory: %d root Markdown files (%d chapters plus this README). "
                "Total chapter word count: 123" % (len(names) + 1, len(names)),
            ]
            readme.write_text("\n".join(body) + "\n", encoding="utf-8")
            self.assertEqual(validate.check_readme(readme, set(names), total_words=123), [])

            reasons = validate.check_readme(readme, set(names), total_words=99)
            self.assertTrue(
                any("declares 123 chapter words, actual 99" in r for r in reasons), reasons
            )

            text = readme.read_text(encoding="utf-8").replace(
                "#116-the-conceptual-spine", "#999-missing"
            )
            readme.write_text(text, encoding="utf-8")
            reasons = validate.check_readme(readme, set(names), total_words=123)
            self.assertTrue(
                any("unresolved fragment" in r and "#999-missing" in r for r in reasons),
                reasons,
            )


if __name__ == "__main__":
    unittest.main()
