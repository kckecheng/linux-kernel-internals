// Mermaid source normalization: two incompatible constructs and the no-collateral-damage constraint.

import { test, expect } from 'bun:test';
import { normalizeMermaidSource } from '../src/render.mjs';

test('normalizeMermaidSource replaces semicolons after colons in sequence diagram notes with commas', () => {
  const source = [
    'sequenceDiagram',
    '    participant G as rcu_gp_kthread()',
    '    participant C1 as CPU 1',
    '    Note over G,C1: Grace period in progress; each CPU must report a quiescent state',
  ].join('\n');
  const out = normalizeMermaidSource(source);
  expect(out).toContain('Note over G,C1: Grace period in progress, each CPU must report a quiescent state');
  expect(out).not.toContain('progress; each CPU');
});

test('normalizeMermaidSource replaces semicolons after colons in sequence diagram messages with commas', () => {
  const source = [
    'sequenceDiagram',
    '    K->>G: rcu_report_qs_rnp() clears CPU 1 bit; root qsmask now zero',
    '    G->>G: rcu_gp_fqs_loop() ends; rcu_gp_cleanup() advances gp_seq',
  ].join('\n');
  const out = normalizeMermaidSource(source);
  expect(out).toContain('K->>G: rcu_report_qs_rnp() clears CPU 1 bit, root qsmask now zero');
  expect(out).toContain('G->>G: rcu_gp_fqs_loop() ends, rcu_gp_cleanup() advances gp_seq');
});

test('normalizeMermaidSource preserves semicolons in classDef lines', () => {
  const source = [
    'flowchart TD',
    '    A[on] --> B[off]',
    '    classDef off stroke-dasharray: 5 5;',
  ].join('\n');
  const out = normalizeMermaidSource(source);
  expect(out).toContain('classDef off stroke-dasharray: 5 5;');
});

test('normalizeMermaidSource leaves semicolons in non-sequence-diagram node labels unchanged', () => {
  const source = 'flowchart TD\n    A["one; two"] --> B\n';
  expect(normalizeMermaidSource(source)).toBe(source);
});

test('normalizeMermaidSource replaces dotted edge labels with text labels', () => {
  const source = 'flowchart TD\n    J -->|"." or ".."| K["handle_dots"]\n';
  const out = normalizeMermaidSource(source);
  expect(out).toContain('J -->|dot or dotdot| K["handle_dots"]');
  expect(out).not.toContain('or ".."');
});

test('normalizeMermaidSource leaves diagrams without target syntax unchanged', () => {
  const source = 'graph TD\n    A[Start] --> B[End]\n';
  expect(normalizeMermaidSource(source)).toBe(source);
});
