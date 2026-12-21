# PDF book build implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 提供一个可复用、可重复运行的构建脚本，把遵循清单格式的 Markdown 书稿构建为带可点击目录、书签大纲和交叉引用的单一 PDF。

**Architecture:** 在 `tools/pdf/` 下建立一个 Node/Bun 工具链：读取清单 → 扫描标题并建立锚点映射 → 改写 `.md` 链接为内部锚点 → 用 markdown-it 生成 HTML 并注入本地 mermaid.js → 由 Playwright 驱动本机 Chrome 打印为 PDF → 用 PyMuPDF 做构建后自检。所有书稿相关的值来自清单、命令行参数或可选配置文件，脚本内不出现本书的文件名或章节数。

**Tech Stack:** Bun, Node 22 ESM, `markdown-it`, `mermaid`, `playwright`（Node API, `channel: 'chrome'`）, Python 3.13 + PyMuPDF, `bun:test` 测试运行器。

**Spec:** `docs/superpowers/specs/2026-12-21-pdf-book-build-design.md`

## Global Constraints

- 源 Markdown、`tools/validate.py`、`tools/chapters.json` 一律不修改。
- 清单格式：`[{ "number": number, "file": string, "title": string, "part": string }]`，顺序与部分归属以清单为准。
- 清单 `title` 与源 H1 去掉 `Chapter N:` 前缀后必须一致，不一致则构建失败。
- 正文来自清单列出的章节；`README.md` 不进入 PDF。
- 链接改写范围仅为章节文件内的 `.md` 链接；本书为 834 个，脚本中不得写死该数字。
- 标题 slug 规则：转小写；删除反引号、冒号、句点、逗号、括号、花括号；保留字母数字、下划线、连字符；空格转连字符；合并连续连字符。该规则必须使 `### 16.2.11 Reverse mapping: how a folio finds its PTEs` 生成 `16211-reverse-mapping-how-a-folio-finds-its-ptes`。
- npm 包一律通过 Bun 安装；`package.json` 中不出现 `^` 或 `~` 版本前缀，使用 `bun add` 解析出的精确版本。
- 章节锚点格式为 `ch<NN>`（两位补零），标题锚点格式为 `h-<章号>-<slug>`。
- 页面为 A4；每章强制分页；页脚显示页码；使用系统字体栈；不做语法高亮。
- TOC 层级为「部分 → 章 → `##` 节」，`###` 与 `####` 不进 TOC 但必须获得锚点与书签。
- 生成物写入 `<root>/build/`，由 `.gitignore` 排除；不纳入版本控制。
- 文档、代码注释与提交信息使用简体中文；代码标识符保持英文。
- 构建脚本默认以 headless 模式打印 PDF（非交互打印任务），提供 `--headed` 标志用于调试。

## Review Focus

- 带片段的链接 `file.md#slug`（本书 3 个）：必须解析到精确标题锚点，下划线与标点剥离规则不能偏差；测试见 Task 2 Step 1。
- `####` 四级标题（本书 8 个）：必须获得唯一锚点与书签，即使不进 TOC；测试见 Task 2 Step 1。
- 同章内重复的标题 slug：必须中止构建并报告冲突位置，不能静默覆盖；测试见 Task 2 Step 1。
- Mermaid 代码块中的特殊字符（冒号、反引号、中文）：必须渲染为 SVG，不能泄漏为正文文本；测试见 Task 3 Step 1。
- 以不同根目录运行脚本：路径、章节数、书名全部来自参数与清单，不得依赖本书路径；测试见 Task 5 Step 1。

---

### Task 1: 脚手架与配置/清单加载

**Files:**
- Create: `tools/pdf/package.json`
- Create: `tools/pdf/book.config.json`
- Create: `tools/pdf/src/config.mjs`
- Create: `tools/pdf/tests/config.test.mjs`
- Create: `tools/pdf/tests/fixtures/mini-book/tools/chapters.json`
- Create: `tools/pdf/tests/fixtures/mini-book/01-first-chapter.md`
- Create: `tools/pdf/tests/fixtures/mini-book/02-second-chapter.md`
- Modify: `.gitignore`

**Interfaces:**
- Consumes: 无。
- Produces: `loadConfig(argv: string[]): BuildConfig`，其中 `BuildConfig = { root: string; manifestPath: string; outPath: string; title: string; subtitle: string | null; tocDepth: 2; headed: boolean }`；`loadManifest(path: string): Chapter[]`，其中 `Chapter = { number: number; file: string; title: string; part: string }`；`Chapter` 类型是后续任务的公共契约。

- [ ] **Step 1: 建立包清单并安装依赖**

在 `tools/pdf/package.json` 中声明 ESM 模块与 `build` 脚本入口。运行：

```bash
cd /d/UTLK/tools/pdf && bun add markdown-it mermaid playwright
```

将 `package.json` 中解析出的版本号去掉 `^` 前缀，写成精确版本并提交 `bun.lock`。`book.config.json` 初始内容为一个空对象 `{}`，表示所有字段使用默认值。

- [ ] **Step 2: 写失败测试**

```js
// tests/config.test.mjs
import { test, expect } from 'bun:test';
import { loadConfig, loadManifest } from '../src/config.mjs';

test('loadConfig 从参数解析根目录并推导默认路径', () => {
  const cfg = loadConfig(['--root', 'tests/fixtures/mini-book', '--title', 'Mini Book']);
  expect(cfg.root).toBe('tests/fixtures/mini-book');
  expect(cfg.manifestPath).toBe('tests/fixtures/mini-book/tools/chapters.json');
  expect(cfg.outPath).toBe('tests/fixtures/mini-book/build/Mini Book.pdf');
  expect(cfg.headed).toBe(false);
});

test('loadConfig 接受 --headed 与 --out 覆盖', () => {
  const cfg = loadConfig(['--root', '/tmp/x', '--headed', '--out', '/tmp/out.pdf']);
  expect(cfg.headed).toBe(true);
  expect(cfg.outPath).toBe('/tmp/out.pdf');
});

test('loadConfig 拒绝未知参数', () => {
  expect(() => loadConfig(['--bogus'])).toThrow(/未知参数/);
});

test('loadManifest 读取清单并保持顺序', () => {
  const chapters = loadManifest('tests/fixtures/mini-book/tools/chapters.json');
  expect(chapters.map(c => c.number)).toEqual([1, 2]);
  expect(chapters[0].part).toBe('I — Fixture');
});
```

mini-book 清单内容：`[{ "number": 1, "file": "01-first-chapter.md", "title": "First chapter", "part": "I — Fixture" }, { "number": 2, "file": "02-second-chapter.md", "title": "Second chapter", "part": "I — Fixture" }]`。两章各含一个 H1（`# Chapter 1: First chapter` / `# Chapter 2: Second chapter`）与一段正文。

- [ ] **Step 3: 运行测试确认失败**

Run: `cd /d/UTLK/tools/pdf && bun test tests/config.test.mjs`
Expected: FAIL，模块不存在。

- [ ] **Step 4: 实现 `src/config.mjs`**

实现 `loadConfig(argv: string[]): BuildConfig` 与 `loadManifest(path: string): Chapter[]`。默认推导规则：`manifestPath = <root>/tools/chapters.json`，`outPath = <root>/build/<title>.pdf`，`title` 优先级为 `--title` > `book.config.json` 的 `title` > 清单目录名。`book.config.json` 可选，缺省字段使用默认值。`loadManifest` 校验：数组非空、编号唯一且递增、文件存在、`title` 非空；任一失败抛出带路径的中文错误。

- [ ] **Step 5: 运行测试确认通过**

Run: `cd /d/UTLK/tools/pdf && bun test tests/config.test.mjs`
Expected: PASS（4 个测试）。

- [ ] **Step 6: 更新 `.gitignore` 并提交**

在 `.gitignore` 追加 `tools/pdf/build/`、`tools/pdf/tests/fixtures/mini-book/build/`、`tools/pdf/node_modules/`。提交：

```bash
git add .gitignore tools/pdf/
git commit -m "feat(pdf): 搭建构建工具脚手架与清单加载"
```

---

### Task 2: 标题扫描、锚点映射与链接改写

**Files:**
- Create: `tools/pdf/src/headings.mjs`
- Create: `tools/pdf/src/links.mjs`
- Create: `tools/pdf/tests/headings.test.mjs`
- Create: `tools/pdf/tests/links.test.mjs`

**Interfaces:**
- Consumes: `Chapter` 类型（Task 1）。
- Produces: `slugify(text: string): string`；`scanHeadings(markdown: string, chapterNumber: number): Heading[]`，其中 `Heading = { level: number; text: string; slug: string; anchor: string }`；`buildAnchorMap(chapters: Chapter[], read: (path: string) => string): Map<string, string>`，键为 `<文件名>` 或 `<文件名>#<slug>`，值为锚点；`rewriteLinks(markdown: string, file: string, anchorMap: Map<string, string>): string`，无法解析时抛出含源文件与行号的错误。

- [ ] **Step 1: 写失败测试**

```js
// tests/headings.test.mjs
import { test, expect } from 'bun:test';
import { slugify, scanHeadings, buildAnchorMap } from '../src/headings.mjs';

test('slugify 遵循剥离规则', () => {
  expect(slugify('16.2.11 Reverse mapping: how a folio finds its PTEs'))
    .toBe('16211-reverse-mapping-how-a-folio-finds-its-ptes');
  expect(slugify('15.2.2 `struct vm_area_struct`: the description of one interval'))
    .toBe('1522-struct-vm_area_struct-the-description-of-one-interval');
});

test('scanHeadings 捕获四级标题并生成唯一锚点', () => {
  const md = '# Chapter 6: System calls\n## 6.1 One\n### 6.1.1 Two\n#### 6.1.1.1 Three\n';
  const hs = scanHeadings(md, 6);
  expect(hs.map(h => h.level)).toEqual([1, 2, 3, 4]);
  expect(hs[3].anchor).toBe('h-6-6111-three');
});

test('scanHeadings 对重复 slug 抛错', () => {
  const md = '## 6.1 Same\n## 6.1 Same\n';
  expect(() => scanHeadings(md, 6)).toThrow(/重复标题/);
});

test('buildAnchorMap 解析带片段的键', () => {
  const chapters = [{ number: 1, file: '01-first-chapter.md', title: 'First chapter', part: 'I' }];
  const read = () => '# Chapter 1: First chapter\n## 1.1 Target: a `thing`\n';
  const map = buildAnchorMap(chapters, read);
  expect(map.get('01-first-chapter.md')).toBe('ch01');
  expect(map.get('01-first-chapter.md#11-target-a-thing')).toBe('h-1-11-target-a-thing');
});
```

```js
// tests/links.test.mjs
import { test, expect } from 'bun:test';
import { rewriteLinks } from '../src/links.mjs';

const map = new Map([
  ['01-first-chapter.md', 'ch01'],
  ['01-first-chapter.md#11-target-a-thing', 'h-1-11-target-a-thing'],
  ['02-second-chapter.md', 'ch02'],
]);

test('rewriteLinks 改写文件链接与片段链接', () => {
  const md = 'See [Chapter 1](01-first-chapter.md) and [section](01-first-chapter.md#11-target-a-thing).\n';
  expect(rewriteLinks(md, '02-second-chapter.md', map))
    .toBe('See [Chapter 1](#ch01) and [section](#h-1-11-target-a-thing).\n');
});

test('rewriteLinks 对未知目标抛错并带行号', () => {
  const md = 'Intro\n[bad](99-missing.md)\n';
  expect(() => rewriteLinks(md, '02-second-chapter.md', map))
    .toThrow(/02-second-chapter.md:2/);
});

test('rewriteLinks 保留非 .md 链接', () => {
  const md = '[ext](https://example.com/x.md)\n';
  expect(rewriteLinks(md, '02-second-chapter.md', map)).toBe(md);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd /d/UTLK/tools/pdf && bun test tests/headings.test.mjs tests/links.test.mjs`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 `src/headings.mjs`**

实现 `slugify` 为一个纯函数，严格按 Global Constraints 中的规则执行。`scanHeadings` 逐行匹配 `^(#{1,4})\s+(.+)$`，提取纯文本标签（去掉行内反引号与 Markdown 强调符号后计算 slug），章级标题的锚点为 `ch<NN>`，其余为 `h-<章号>-<slug>`；同一章内 slug 重复即抛错。`buildAnchorMap` 对每章读入文本，先放入 `<文件名> → ch<NN>`，再放入每个标题的 `<文件名>#<slug> → 锚点`。

- [ ] **Step 4: 实现 `src/links.mjs`**

实现 `rewriteLinks`：用正则匹配 `[text](target)`，仅处理 `target` 不以协议或 `/` 开头、且以 `.md` 结尾（可含 `#片段`）的链接；按原样保留链接文本；在 `anchorMap` 中查目标，未命中则抛出含 `file:line` 的中文错误。命中后把 `target` 替换为 `#<锚点>`。

- [ ] **Step 5: 运行测试确认通过**

Run: `cd /d/UTLK/tools/pdf && bun test tests/headings.test.mjs tests/links.test.mjs`
Expected: PASS（7 个测试）。

- [ ] **Step 6: 提交**

```bash
git add tools/pdf/src/headings.mjs tools/pdf/src/links.mjs tools/pdf/tests/
git commit -m "feat(pdf): 实现标题锚点与交叉引用改写"
```

---

### Task 3: HTML 渲染、TOC 生成与 Mermaid 注入

**Files:**
- Create: `tools/pdf/src/render.mjs`
- Create: `tools/pdf/tests/render.test.mjs`
- Create: `tools/pdf/src/mermaid-runtime.mjs`

**Interfaces:**
- Consumes: `BuildConfig`、`Chapter`、`Heading`（Task 1、2）；`rewriteLinks`（Task 2）。
- Produces: `renderBook(chapters: Chapter[], config: BuildConfig, anchorMap: Map<string, string>, read: (path: string) => string): RenderResult`，其中 `RenderResult = { html: string; headingCount: number; internalLinkCount: number }`；`MERMAID_RUNTIME: string`，可注入页面的 mermaid 初始化脚本。

- [ ] **Step 1: 写失败测试**

```js
// tests/render.test.mjs
import { test, expect } from 'bun:test';
import { renderBook } from '../src/render.mjs';

const chapters = [{ number: 1, file: '01-first-chapter.md', title: 'First chapter', part: 'I — Fixture' }];
const config = { root: '', manifestPath: '', outPath: '', title: 'Mini Book', subtitle: null, tocDepth: 2, headed: false };
const anchorMap = new Map([
  ['01-first-chapter.md', 'ch01'],
  ['01-first-chapter.md#11-a-section', 'h-1-11-a-section'],
]);

test('renderBook 生成标题页与 TOC，并为标题写入 id', () => {
  const read = () => '# Chapter 1: First chapter\n## 1.1 A `section`: with colon\nText [link](01-first-chapter.md).\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  expect(html).toContain('<h1 id="ch01">Chapter 1: First chapter</h1>');
  expect(html).toContain('id="h-1-11-a-section"');
  expect(html).toContain('href="#ch01"');
  expect(html).toContain('href="#h-1-11-a-section"');
});

test('renderBook 注入 mermaid 运行时且不输出原始 mermaid 围栏', () => {
  const read = () => '# Chapter 1: First chapter\n```mermaid\ngraph TD\n  A[Colon: `code`] --> B\n```\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  expect(html).toContain('class="mermaid"');
  expect(html).not.toContain('```mermaid');
  expect(html).toContain('mermaid.initialize');
});

test('renderBook 只对 ## 生成 TOC 条目', () => {
  const read = () => '# Chapter 1: First chapter\n## 1.1 Section\n### 1.1.1 Subsection\n#### 1.1.1.1 Deep\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  const toc = html.slice(html.indexOf('id="book-toc"'), html.indexOf('id="book-body"'));
  expect(toc).toContain('1.1 Section');
  expect(toc).not.toContain('1.1.1 Subsection');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd /d/UTLK/tools/pdf && bun test tests/render.test.mjs`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 `src/render.mjs`**

实现 `renderBook`：按清单顺序读取每章，调用 `rewriteLinks` 后用 `markdown-it` 转 HTML；用 markdown-it 的 `renderToken` 或渲染后正则为 `h1`–`h4` 注入 `id`（来自 `buildAnchorMap` 的同一 slug 规则）；把 `mermaid` 代码块包裹为 `<div class="mermaid">`。生成标题页（书名、副标题、日期留白）与 `id="book-toc"` 的目录区块，目录按清单 `part` 分组，章条目来自 `title` 字段的校验结果，节条目来自该章的 `##` 标题。目录条目为 `<a href="#锚点">`。正文置于 `id="book-body"`。注入 `MERMAID_RUNTIME` 与分页 CSS（`h1` 前 `page-break-before: always`，首章与标题页例外；`.mermaid svg { max-width: 100%; height: auto; }`）。返回 `RenderResult`：`headingCount` 为全稿 `h1`–`h4` 总数，`internalLinkCount` 为 PDF 中全部内部链接实例总数，即正文改写后的 `#锚点` 链接加上目录页自身生成的 `#锚点` 链接（两者都以 `<a href="#...">` 形式输出，计数时合并）。

- [ ] **Step 4: 实现 `src/mermaid-runtime.mjs`**

导出 `MERMAID_RUNTIME` 字符串：用 `mermaid.initialize({ startOnLoad: false, theme: 'default' })`，在 `window.addEventListener('load')` 中调用 `mermaid.run()`，完成后给 `<body>` 设置 `data-mermaid-done="1"`；失败时设置 `data-mermaid-error` 并写入错误信息。运行时不得引用 CDN 地址，mermaid 浏览器包由构建时复制到输出目录并通过相对路径加载。

- [ ] **Step 5: 运行测试确认通过**

Run: `cd /d/UTLK/tools/pdf && bun test tests/render.test.mjs`
Expected: PASS（3 个测试）。

- [ ] **Step 6: 提交**

```bash
git add tools/pdf/src/render.mjs tools/pdf/src/mermaid-runtime.mjs tools/pdf/tests/render.test.mjs
git commit -m "feat(pdf): 实现 HTML 渲染与可点击目录"
```

---

### Task 4: PDF 打印与构建后自检

**Files:**
- Create: `tools/pdf/src/print.mjs`
- Create: `tools/pdf/verify.py`
- Create: `tools/pdf/tests/print.test.mjs`

**Interfaces:**
- Consumes: `BuildConfig`（Task 1）；`renderBook` 输出（Task 3）。
- Produces: `printPdf(html: string, config: BuildConfig, assetsDir: string): Promise<void>`；`verify.py` 命令行接口为 `python verify.py <pdf> <manifest> --expected-links <n>`，退出码 0 表示通过。

- [ ] **Step 1: 写失败测试**

```js
// tests/print.test.mjs
import { test, expect } from 'bun:test';
import { buildPrintOptions } from '../src/print.mjs';

test('buildPrintOptions 使用 A4、背景图形与页边距', () => {
  const opts = buildPrintOptions();
  expect(opts.format).toBe('A4');
  expect(opts.printBackground).toBe(true);
  expect(opts.margin).toEqual({ top: '18mm', bottom: '18mm', left: '18mm', right: '18mm' });
});

test('buildPrintOptions 启用标题书签大纲与页脚', () => {
  const opts = buildPrintOptions();
  expect(opts.outline).toBe(true);
  expect(opts.displayHeaderFooter).toBe(true);
});
```

`verify.py` 的测试在 Task 5 的端到端流程中以真实 PDF 验证，此处不单独写单测。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd /d/UTLK/tools/pdf && bun test tests/print.test.mjs`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 `src/print.mjs`**

导出 `buildPrintOptions()` 返回上述固定值。`printPdf` 把 HTML 写入临时目录，从 `node_modules/mermaid/dist/` 复制浏览器包到同目录，用 `chromium.launch({ channel: 'chrome', headless: !config.headed })` 打开 `file://` 页面，等待 `body[data-mermaid-done="1"]` 或 `body[data-mermaid-error]`，后者出现则抛错；随后调用 `page.pdf({ ...buildPrintOptions(), path: config.outPath })`。确保输出目录存在，结束时关闭浏览器。

- [ ] **Step 4: 实现 `verify.py`**

命令行接口：`python verify.py <pdf> <manifest> --expected-links <n> [--expected-targets <json>] [--headings <count>]`。用 PyMuPDF 打开 PDF：页数必须大于零；`doc.get_toc()` 必须包含清单中每一章的 H1 文本（去掉 `Chapter N:` 前缀后逐项匹配），缺失即退出码 1 并列出缺失项；若提供 `--headings`，大纲条目数必须不小于该值，否则退出码 1；内部链接以**唯一目标集合**为不变式——Chrome 会把跨行的同一链接拆成多条注释，原始注释数与渲染端 `href="#..."` 实例数不一致，因此 `--expected-links` 表示唯一目标数，传入 `--expected-targets` 时再按集合精确比对（原始注释数仅作信息打印），不一致即退出码 1 并报告实际值；同时确认每个内部链接的目标都存在对应大纲条目或锚点，孤立链接退出码 1。不写死章节数，全部从清单推导。所有提示与错误信息使用简体中文。由此 Task 5 的入口需额外传入渲染阶段统计的标题总数作为 `--headings`，并把渲染结果的唯一目标列表写入临时 JSON 经 `--expected-targets` 传入（详见 `tools/pdf/README.md`「自检不变式」）。

- [ ] **Step 5: 运行测试确认通过**

Run: `cd /d/UTLK/tools/pdf && bun test tests/print.test.mjs`
Expected: PASS（2 个测试）。

- [ ] **Step 6: 提交**

```bash
git add tools/pdf/src/print.mjs tools/pdf/verify.py tools/pdf/tests/print.test.mjs
git commit -m "feat(pdf): 实现 Chrome 打印与 PyMuPDF 自检"
```

---

### Task 5: 编排入口、复用性验证与本书交付

**Files:**
- Create: `tools/pdf/build.mjs`
- Create: `tools/pdf/README.md`
- Modify: `.gitignore`（如 Task 1 未完成则在此补齐）

**Interfaces:**
- Consumes: `loadConfig`、`loadManifest`（Task 1）；`buildAnchorMap`、`rewriteLinks`（Task 2）；`renderBook`（Task 3）；`printPdf`（Task 4）。
- Produces: 可执行入口 `bun run tools/pdf/build.mjs --root <dir> [--manifest <path>] [--out <path>] [--title <str>] [--headed]`；产物 `<root>/build/<title>.pdf`。

- [ ] **Step 1: 写复用性端到端测试**

```js
// tests/e2e.test.mjs
import { test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';

test('以不同书稿根目录运行构建入口可生成 PDF', () => {
  const root = 'tests/fixtures/mini-book';
  const out = `${root}/build/mini-e2e.pdf`;
  const r = spawnSync('bun', ['run', 'build.mjs', '--root', root, '--title', 'Mini Book', '--out', out],
    { cwd: 'tools/pdf', encoding: 'utf8' });
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('构建完成');
});
```

mini-book 的两章需补入一个 `.md` 交叉引用和一个 Mermaid 块，用于覆盖完整链路。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd /d/UTLK/tools/pdf && bun test tests/e2e.test.mjs`
Expected: FAIL，入口不存在。

- [ ] **Step 3: 实现 `tools/pdf/build.mjs`**

流程：解析配置 → 载入清单 → `buildAnchorMap` → 逐章调用 `rewriteLinks` 并交 `renderBook`，取得 `RenderResult` → 将 `result.html` 交 `printPdf` → 用 `spawnSync` 调用 `python verify.py <out> <manifest> --expected-links <result.internalLinkCount> --headings <result.headingCount>` → 自检失败则删除产物并以非零码退出 → 成功时打印 `构建完成: <路径>`。所有提示使用简体中文。

- [ ] **Step 4: 运行端到端测试确认通过**

Run: `cd /d/UTLK/tools/pdf && bun test tests/e2e.test.mjs`
Expected: PASS（1 个测试），且 `tests/fixtures/mini-book/build/mini-e2e.pdf` 存在。

- [ ] **Step 5: 写 `tools/pdf/README.md`**

用简体中文说明：一次性依赖安装、参数列表、对本书的示例命令、清单格式、复用方式、自检失败时的排查顺序。示例命令指向本书路径，但正文明确脚本与路径解耦。

- [ ] **Step 6: 运行全部测试并提交**

Run: `cd /d/UTLK/tools/pdf && bun test`
Expected: 全部 PASS。

```bash
git add tools/pdf/build.mjs tools/pdf/README.md tools/pdf/tests/e2e.test.mjs tools/pdf/tests/fixtures/
git commit -m "feat(pdf): 加入构建入口与复用性验证"
```

- [ ] **Step 7: 对本书执行真实构建与人工抽查**

依次运行：

```bash
cd /d/UTLK && python linux-kernel-internals-6.18/tools/validate.py --all
cd /d/UTLK/tools/pdf && bun run build.mjs --root ../../linux-kernel-internals-6.18 --title "Understanding the Linux Kernel 6.18 Internals"
```

确认：输出 PDF 存在；自检通过；人工抽查目录跳转、书内交叉引用跳转、至少三处 Mermaid 图显示。保留生成物在磁盘上供用户查阅，但不提交。

---
