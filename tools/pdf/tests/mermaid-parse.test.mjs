import { test, expect } from 'bun:test';
import { extractMermaidBlocks, parseMermaidBlocks } from '../src/mermaid-parse.mjs';

test('extractMermaidBlocks extracts only mermaid fences and records start lines', () => {
  const md = [
    '# Heading',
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

test('parseMermaidBlocks reports semicolons in sequence notes and quoted dotted edge labels', async () => {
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

test('parseMermaidBlocks does not launch a browser for an empty list', async () => {
  expect(await parseMermaidBlocks([])).toEqual([]);
});
