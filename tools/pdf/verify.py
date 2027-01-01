#!/usr/bin/env python3
"""Post-build self-check: verify PDF outline, chapter coverage and internal links with PyMuPDF."""

import argparse
import json
import re
import sys
from pathlib import Path

try:
    import pymupdf as fitz
except ImportError:  # compatibility with older PyMuPDF releases
    import fitz

# Chapter H1 prefix; matches the renderer and accepts colon or dash variants.
CHAPTER_PREFIX = re.compile(r'^Chapter\s+\d+\s*(?::|—|–)\s*')
# Internal link kinds: explicit GOTO and named destinations.
INTERNAL_KINDS = (fitz.LINK_GOTO, fitz.LINK_NAMED)


def fail(message):
    """Print an error to stderr and exit with status 1."""
    print(f'Self-check failed: {message}', file=sys.stderr)
    sys.exit(1)


def load_manifest(path):
    """Read the chapter manifest and return its titles."""
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as exc:
        fail(f'Failed to read manifest: {path} ({exc})')
    if not isinstance(data, list) or not data:
        fail(f'Manifest must be a non-empty array: {path}')
    titles = []
    for index, entry in enumerate(data):
        if not isinstance(entry, dict) or not isinstance(entry.get('title'), str) or not entry['title'].strip():
            fail(f'Manifest entry missing title: {path}[{index}]')
        titles.append(entry['title'].strip())
    return titles


def normalize_title(title):
    """Strip the Chapter N: prefix from a chapter H1 and trim whitespace."""
    return CHAPTER_PREFIX.sub('', str(title)).strip()


def named_destinations(doc):
    """Collect all named destinations (anchor names) from the PDF catalog /Dests."""
    names = set()
    try:
        catalog = doc.pdf_catalog()
        kind, value = doc.xref_get_key(catalog, 'Dests')
        if kind == 'xref':
            obj = doc.xref_object(int(value.split()[0]))
        elif kind == 'dict':
            obj = value
        else:
            return names
        for match in re.finditer(r'/([^\s/<>\[\]()]+)\s*\[', obj):
            names.add(match.group(1))
    except (ValueError, TypeError):
        pass
    return names


def main(argv=None):
    parser = argparse.ArgumentParser(description='PDF post-build self-check')
    parser.add_argument('pdf', help='path to the PDF to check')
    parser.add_argument('manifest', help='path to the chapter manifest')
    parser.add_argument('--expected-links', type=int, default=None,
                        help='expected unique internal link targets (not raw annotations); both must hold when given with --expected-targets')
    parser.add_argument('--expected-targets', default=None,
                        help='path to a JSON file with the expected target set; compared exactly when given')
    parser.add_argument('--headings', type=int, default=None, help='minimum expected outline entries')
    args = parser.parse_args(argv)
    if args.expected_links is None and args.expected_targets is None:
        parser.error('Provide either --expected-links or --expected-targets')

    chapter_titles = load_manifest(args.manifest)

    expected_targets = None
    if args.expected_targets is not None:
        try:
            data = json.loads(Path(args.expected_targets).read_text(encoding='utf-8'))
        except (OSError, ValueError) as exc:
            fail(f'Failed to read expected target set: {args.expected_targets} ({exc})')
        if not isinstance(data, list) or any(not isinstance(item, str) for item in data):
            fail(f'Expected target set must be an array of strings: {args.expected_targets}')
        expected_targets = set(data)

    try:
        doc = fitz.open(args.pdf)
    except Exception as exc:
        fail(f'Unable to open PDF: {args.pdf} ({exc})')

    with doc:
        page_count = doc.page_count
        if page_count <= 0:
            fail('PDF has zero pages')

        toc = doc.get_toc(simple=False)
        h1_titles = {normalize_title(entry[1]) for entry in toc if entry[0] == 1}
        missing = [title for title in chapter_titles if title not in h1_titles]
        if missing:
            fail(f'Outline missing chapter H1s: {", ".join(missing)}')

        if args.headings is not None and len(toc) < args.headings:
            fail(f'Too few outline entries: got {len(toc)}, expected at least {args.headings}')

        # Outline target pages (0-based) and named destinations form the valid target set.
        outline_pages = set()
        for entry in toc:
            dest = entry[3] if len(entry) > 3 else None
            if isinstance(dest, dict) and isinstance(dest.get('page'), int):
                outline_pages.add(dest['page'])
            elif isinstance(entry[2], int) and entry[2] >= 1:
                outline_pages.add(entry[2] - 1)
        dests = named_destinations(doc)

        # Chrome splits a single wrapping link into multiple annotations, so the raw
        # annotation count is not a valid invariant. The stable invariant is the set of
        # unique named targets, corresponding one-to-one with href="#..." on the render side.
        internal = []
        actual_targets = set()
        orphans = []
        for page_index in range(page_count):
            for link in doc[page_index].get_links():
                if link.get('kind') not in INTERNAL_KINDS:
                    continue
                internal.append(page_index)
                target = link.get('page')
                target_ok = isinstance(target, int) and 0 <= target < page_count
                name = link.get('nameddest')
                if name:
                    actual_targets.add(name)
                    anchor_ok = name in dests
                else:
                    anchor_ok = target in outline_pages
                if not target_ok or not anchor_ok:
                    orphans.append((page_index, name, target))

        if expected_targets is not None:
            if args.expected_links is not None and len(expected_targets) != args.expected_links:
                fail(f'Expected target set size disagrees with --expected-links: set has '
                     f'{len(expected_targets)}, --expected-links is {args.expected_links}')
            if actual_targets != expected_targets:
                missing = sorted(expected_targets - actual_targets)
                extra = sorted(actual_targets - expected_targets)
                fail(f'Internal link target set mismatch: missing {missing}, extra {extra}')
        elif args.expected_links is not None and len(actual_targets) != args.expected_links:
            fail(f'Unique internal link target count mismatch: got {len(actual_targets)}, '
                 f'expected {args.expected_links} ({len(internal)} raw annotations, informational only)')
        if orphans:
            detail = '; '.join(
                f'page {page + 1} -> {name or f"page {target}"}' for page, name, target in orphans[:10]
            )
            fail(f'Found {len(orphans)} orphan internal link(s) (target has no outline entry or anchor): {detail}')

    print(f'Self-check passed: PDF has {page_count} pages, {len(toc)} outline entries, '
          f'{len(actual_targets)} unique internal link targets ({len(internal)} raw annotations).')
    return 0


if __name__ == '__main__':
    sys.exit(main())
