# PDF 书稿构建工具

把一组 Markdown 章节渲染为带标题页、可点击目录、书内交叉引用与 Mermaid 图的 PDF，并在落盘后用 PyMuPDF 自检。脚本与任何具体书稿解耦：只要提供书稿根目录与章节清单，即可构建另一本书；下文示例命令中的本书路径仅为演示。

## 一次性依赖

- **Bun**：运行构建与测试。
- **Python 3 + PyMuPDF**：运行自检脚本 `verify.py`（`pip install pymupdf`）。
- **Google Chrome（稳定版）**：打印模块以 `channel: 'chrome'` 启动本机 Chrome，不随 npm 安装。

在工具目录执行一次：

```bash
cd tools/pdf
bun install
```

依赖版本固定在 `package.json`，刷新锁文件用 `bun install`，不要手动改动版本号前缀。

## 命令与参数

```bash
cd tools/pdf
bun run build.mjs --root <书稿根目录> [选项]
```

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `--root <dir>` | 是 | 书稿根目录，章节文件相对它存放 |
| `--manifest <path>` | 否 | 章节清单，默认 `<root>/tools/chapters.json` |
| `--out <path>` | 否 | 输出 PDF，默认 `<root>/build/<title>.pdf` |
| `--title <str>` | 否 | 书名，默认取 `<root>/tools/book.json` 的 `title`，无该文件时取书稿根目录名 |
| `--subtitle <str>` | 否 | 副标题，默认取 `<root>/tools/book.json` 的 `subtitle`，缺省时无副标题 |
| `--covers <str>` | 否 | 封面基线行取值，渲染为 `Covers <str>`；默认取 `<root>/tools/book.json` 的 `covers` |
| `--headed` | 否 | 使用有头浏览器，便于调试渲染 |

书名、副标题与封面基线取值优先级：命令行参数 > `<root>/tools/book.json` > `book.config.json` > 默认值。生成物写入 `<root>/build/`，已由 `.gitignore` 排除，不纳入版本控制。

### 书稿元数据 `tools/book.json`

书稿可在 `<root>/tools/book.json` 放置元数据，作为书名、副标题与基线行的默认来源：

```json
{
  "title": "Book title",
  "subtitle": "A short subtitle",
  "covers": "Platform 1.2 (arch)"
}
```

`title` 与 `covers` 为必填非空字符串，`subtitle` 可选。缺少必填字段或解析失败时构建报错并指明文件；没有该文件时退回旧默认值（书名取书稿根目录名）。默认产物为 `<root>/build/<title>.pdf`，文件名不带版本号。

### 本书示例

```bash
cd tools/pdf
python ../../linux-kernel-internals/tools/validate.py --all --mermaid --kernel-root ../../linux-7.4
bun run build.mjs --root ../../linux-kernel-internals
```

只传 `--root` 即可：书名、副标题与封面基线均来自 `<root>/tools/book.json`，产物为 `linux-kernel-internals/build/Linux Kernel Internals.pdf`。

可从任意目录调用，只要 `--root`、`--manifest`、`--out` 指向正确位置；默认路径均相对 `--root` 解析。

### 独立的 Mermaid 语法检查

`check-mermaid.mjs` 提取 Markdown 中的 ```mermaid 围栏，用本机 Chrome 里的 `mermaid.parse()` 逐块解析原始源码（不做任何规范化）：

```bash
bun tools/pdf/check-mermaid.mjs linux-kernel-internals/*.md
```

退出码 0 表示全部围栏可被 Mermaid 13 解析；失败时按 `FAIL <文件>:<行号>: <错误>` 逐条输出并以 1 退出。`validate.py --all --mermaid` 与单章 `validate.py --mermaid <章节>` 内部调用同一检查。

## 章节清单格式

`chapters.json` 是非空 JSON 数组，每项字段如下：

```json
[
  { "number": 1, "file": "01-first-chapter.md", "title": "First chapter", "part": "I — Fixture" }
]
```

- `number`：整数，必须唯一且递增；决定章锚点 `ch<NN>`。
- `file`：相对书稿根目录的章节文件路径。
- `title`：必须与源 H1 去掉 `Chapter N:`（兼容冒号与破折号）后的文本完全一致。
- `part`：所属部分名称，用于目录分组。

小节标题（`##`）进入目录并获得 `h-<N>-<slug>` 锚点；`###`、`####` 仅获得锚点。书内 `.md` 相对链接（可带 `#片段`）会被改写为 PDF 内部锚点；围栏代码块与行内代码中的链接原样保留。

### Mermaid 源码规范化（仅内存）

书稿源文件现已全部是 Mermaid 13 可直接解析的合法写法（由 `check-mermaid.mjs` 验证）；渲染阶段仍保留下面的内存规范化作为历史稿件的容错，**不回写源 Markdown**：

- `sequenceDiagram` 的消息行/注释行：把冒号之后说明文本里的分号 `;` 换成逗号 `,`（分号会被 Mermaid 当作语句分隔符，导致「Expected an arrow」错误）。只改消息/注释行冒号后的文本，其余分号（例如 flowchart 的 `classDef off stroke-dasharray: 5 5;`）原样保留。
- 点号边标签 `|"." or ".."|` 换成文字标签 `|dot or dotdot|`，避免带引号标签的解析错误。

该规范化由 `src/render.mjs` 的 `normalizeMermaidSource()` 完成，仅在 mermaid 围栏转为 `<div class="mermaid">` 时生效；源文件与清单不受影响。

### 自检不变式

`verify.py` 以**唯一内部链接目标集合**为判断依据，而非原始链接注释数：Chrome 会把跨行的同一链接拆成多条注释，原始注释数与渲染端 `href="#..."` 的实例数不一致。入口把渲染结果的唯一目标列表写入临时 JSON，经 `--expected-targets` 显式传给 `verify.py` 做集合精确比对；不传集合时退化为比对唯一目标数。`--expected-links` 语义为「唯一目标数」，原始注释数仅作信息打印。每条链接仍做目标有效性（孤立链接）检查。

## 复用方式

1. 准备书稿目录，按清单格式写好 `tools/chapters.json` 与章节 Markdown。
2. 运行上面的构建命令，按需传 `--root`、`--title`、`--out`。
3. 入口自动完成：解析配置 → 载入清单 → 建立锚点 → 渲染 → Chrome 打印 → `verify.py` 自检；成功打印「构建完成: <路径>」。

`tools/pdf/tests/fixtures/mini-book/` 是最小复用样例，端到端测试用它验证完整链路（含 `.md` 交叉引用与 Mermaid 图）。

## 自检失败排查顺序

自检失败时产物会被删除，请先按以下顺序定位：

1. 阅读 stderr 的中文提示，确认是「链接数不符」「缺章」「大纲不足」还是「孤立链接」。
2. 核对清单 `title` 与每章 H1 是否一致、章节文件是否存在、编号是否唯一递增。
3. 核对 `.md` 交叉引用目标是否存在；改写失败会报出「源文件:行号」与原始目标。
4. 若为「Mermaid 渲染失败」，检查对应 `mermaid` 围栏语法；打印阶段会显式报错。
5. 手动复跑自检并对比唯一目标数：
   `python verify.py <pdf> <manifest> --expected-links <n> --headings <count>`；
   若提示「目标集合不符」，用 `--expected-targets <targets.json>` 传入渲染端提取的唯一目标列表做精确比对。
6. 确认本机已安装 Google Chrome 与 PyMuPDF；必要时用 `--headed` 观察浏览器渲染。

## 测试

```bash
cd tools/pdf
bun test
```

端到端测试会真实构建 mini-book 的 PDF，并独立运行 `verify.py` 复核。
