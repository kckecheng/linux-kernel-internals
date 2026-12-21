import { test, expect } from 'bun:test';
import { extractMermaidBlocks, parseMermaidBlocks } from '../src/mermaid-parse.mjs';

test('extractMermaidBlocks 只提取 mermaid 围栏并记录起始行号', () => {
  const md = [
    '# 标题',
    '',
    '```mermaid',
    'flowchart TD',
    '    A --> B',
    '```',
    '',
    '```c',
    'int x;',
    '```',
    '',
    '```mermaid',
    'sequenceDiagram',
    '    A->>B: hi',
    '```',
  ].join('\n');
  const blocks = extractMermaidBlocks(md);
  expect(blocks.length).toBe(2);
  expect(blocks[0].startLine).toBe(3);
  expect(blocks[0].source).toBe('flowchart TD\n    A --> B');
  expect(blocks[1].startLine).toBe(12);
  expect(blocks[1].source).toBe('sequenceDiagram\n    A->>B: hi');
});

test('parseMermaidBlocks 报告序列图说明文本中的分号与带引号的点号边标签', async () => {
  const blocks = [
    {
      startLine: 1,
      source: 'sequenceDiagram\n    Note over A: Grace period in progress; each CPU reports',
    },
    {
      startLine: 2,
      source: 'flowchart TD\n    J -->|"." or ".."| K["handle_dots"]',
    },
    {
      startLine: 3,
      source: 'sequenceDiagram\n    Note over A: Grace period in progress, each CPU reports',
    },
    {
      startLine: 4,
      source: 'flowchart TD\n    J -->|dot or dotdot| K["handle_dots"]',
    },
  ];
  const failures = await parseMermaidBlocks(blocks);
  expect(failures.map(item => item.startLine)).toEqual([1, 2]);
});

test('parseMermaidBlocks 对空列表不启动浏览器', async () => {
  expect(await parseMermaidBlocks([])).toEqual([]);
});
