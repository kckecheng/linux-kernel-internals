#!/usr/bin/env python3
"""构建后自检：用 PyMuPDF 核对 PDF 的大纲、章节覆盖与内部链接。"""

import argparse
import json
import re
import sys
from pathlib import Path

try:
    import pymupdf as fitz
except ImportError:  # 兼容旧版 PyMuPDF
    import fitz

# 章节 H1 前缀；与渲染端保持一致，兼容冒号与破折号排版变体。
CHAPTER_PREFIX = re.compile(r'^Chapter\s+\d+\s*(?::|—|–)\s*')
# 内部链接类别：显式跳转与命名目标。
INTERNAL_KINDS = (fitz.LINK_GOTO, fitz.LINK_NAMED)


def fail(message):
    """输出中文错误并以退出码 1 结束。"""
    print(f'自检失败：{message}', file=sys.stderr)
    sys.exit(1)


def load_manifest(path):
    """读取章节清单，返回清单 title 列表。"""
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as exc:
        fail(f'读取清单失败: {path}（{exc}）')
    if not isinstance(data, list) or not data:
        fail(f'清单必须为非空数组: {path}')
    titles = []
    for index, entry in enumerate(data):
        if not isinstance(entry, dict) or not isinstance(entry.get('title'), str) or not entry['title'].strip():
            fail(f'清单条目缺少 title: {path}[{index}]')
        titles.append(entry['title'].strip())
    return titles


def normalize_title(title):
    """去掉章节 H1 的 Chapter N: 前缀并去除首尾空白。"""
    return CHAPTER_PREFIX.sub('', str(title)).strip()


def named_destinations(doc):
    """从 PDF 目录的 /Dests 中取回全部命名目标（即锚点名）。"""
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
    parser = argparse.ArgumentParser(description='PDF 构建后自检')
    parser.add_argument('pdf', help='待检查的 PDF 路径')
    parser.add_argument('manifest', help='章节清单路径')
    parser.add_argument('--expected-links', type=int, default=None,
                        help='期望的唯一内部链接目标数（非原始注释数）；与 --expected-targets 同时提供时两者都必须成立')
    parser.add_argument('--expected-targets', default=None,
                        help='期望目标集合的 JSON 文件路径；提供时按集合精确比对')
    parser.add_argument('--headings', type=int, default=None, help='期望的最小大纲条目数')
    args = parser.parse_args(argv)
    if args.expected_links is None and args.expected_targets is None:
        parser.error('必须提供 --expected-links 或 --expected-targets 之一')

    chapter_titles = load_manifest(args.manifest)

    expected_targets = None
    if args.expected_targets is not None:
        try:
            data = json.loads(Path(args.expected_targets).read_text(encoding='utf-8'))
        except (OSError, ValueError) as exc:
            fail(f'读取期望目标集合失败: {args.expected_targets}（{exc}）')
        if not isinstance(data, list) or any(not isinstance(item, str) for item in data):
            fail(f'期望目标集合必须为字符串数组: {args.expected_targets}')
        expected_targets = set(data)

    try:
        doc = fitz.open(args.pdf)
    except Exception as exc:
        fail(f'无法打开 PDF: {args.pdf}（{exc}）')

    with doc:
        page_count = doc.page_count
        if page_count <= 0:
            fail('PDF 页数为 0')

        toc = doc.get_toc(simple=False)
        h1_titles = {normalize_title(entry[1]) for entry in toc if entry[0] == 1}
        missing = [title for title in chapter_titles if title not in h1_titles]
        if missing:
            fail(f'大纲缺少章节 H1：{"、".join(missing)}')

        if args.headings is not None and len(toc) < args.headings:
            fail(f'大纲条目数不足：实际 {len(toc)}，期望至少 {args.headings}')

        # 大纲目标页（0 基）和命名目标共同构成合法链接目标集合。
        outline_pages = set()
        for entry in toc:
            dest = entry[3] if len(entry) > 3 else None
            if isinstance(dest, dict) and isinstance(dest.get('page'), int):
                outline_pages.add(dest['page'])
            elif isinstance(entry[2], int) and entry[2] >= 1:
                outline_pages.add(entry[2] - 1)
        dests = named_destinations(doc)

        # Chrome 会把跨行的同一链接拆成多条注释，原始注释数不可作为不变式。
        # 真正稳定的是「唯一命名目标集合」：与渲染端 href="#..." 的目标一一对应。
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
                fail(f'期望目标数与 --expected-links 不符：集合 {len(expected_targets)} 个，'
                     f'--expected-links 为 {args.expected_links} 个')
            if actual_targets != expected_targets:
                missing = sorted(expected_targets - actual_targets)
                extra = sorted(actual_targets - expected_targets)
                fail(f'内部链接目标集合不符：缺失 {missing}，多余 {extra}')
        elif args.expected_links is not None and len(actual_targets) != args.expected_links:
            fail(f'内部链接唯一目标数不符：实际 {len(actual_targets)}，期望 {args.expected_links}'
                 f'（原始注释 {len(internal)} 条，仅作参考）')
        if orphans:
            detail = '、'.join(
                f'第 {page + 1} 页 -> {name or f"第 {target} 页"}' for page, name, target in orphans[:10]
            )
            fail(f'发现 {len(orphans)} 条孤立内部链接（目标无对应大纲条目或锚点）：{detail}')

    print(f'自检通过：PDF 共 {page_count} 页，大纲 {len(toc)} 项，'
          f'唯一内部链接目标 {len(actual_targets)} 个（原始注释 {len(internal)} 条）。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
