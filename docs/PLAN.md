# 协议文献阅读器（DSH 插件）实施方案

> 版本 v0.1 ｜ 2026-12-08 ｜ 状态：待你确认 3 个关键选型后进入实现
> 依据：本机 DSH 0.2.2-rc.5 实测（见 `docs/research/dsh-capabilities.md`）+ 外部同类工具调研（见 `docs/research/external-tools.md`）

---

## 1. 我对需求的理解

你要解决的不是「翻译 PDF」，而是**一个人读英文标准协议的完整工作流**：读 → 不懂 → 问 AI → 标记 → 下次还能找回来 → 让 AI 基于整份协议回答。DSH 现在缺的是「AI 对话」和「原文」同时在场的阅读位。

拆成 6 件事，对应你提的 5 点 + 1 个隐含前提：

| # | 需求 | 本质 |
|---|---|---|
| 0 | 一屏原文 + 一屏 AI 对话 | **布局**（DSH 右侧栏就是第二屏，天生可做） |
| 1 | 「输入协议 → 建知识库」，产物类似 `C:\xiaojinxing\RDMA\doc\kb\vol1r1.4` | **结构化索引 + 检索工具**，让模型回答时能落到「第几页/哪一条」 |
| 2 | 实时翻译：选中→右侧显示；或左右分屏双语对照且版式一致 | **两个能力**：选区即时翻译（轻） + 全文预翻译双栏（重，主要是段落对齐与成本） |
| 3 | 高亮标注、评论 | **锚定（anchoring）**：怎么在 PDF 上把「这段话」稳定记住（缩放、重开、换机器都不丢） |
| 4 | 支持 PDF、DOCX | DOCX 有现成转换（内置 LibreOffice），不必自研版式引擎 |
| 5 | 选中 → 右键 → AI 解释（像 VS Code explain） | **协议语义提示模板** + 流式输出；这是真正的差异化 |

**关键判断：这个插件的核心竞争力不是「翻译」，而是「锚定 + 协议语义 + 让 AI 的每句话都能跳回原文」。** 翻译谁都能做，但「AI 说『见 9.6.1.5 的 C9-26』，点一下就跳到那一页并高亮」只有阅读器能做。

---

## 2. 外部调研结论（决定架构的 6 条）

完整调研见 `docs/research/external-tools.md`（13 个来源、逐项许可证核实）。只列影响决策的：

1. **许可证把方案劈成两半**：PDF.js(Apache-2.0)、Hypothesis 锚定算法(BSD-2) 可自由借用；**BabelDOC / PDFMathTranslate / PyMuPDF / DocLayout-YOLO / 两个 Zotero 插件全是 AGPL-3.0**。→ 「改 PDF、回写双语 PDF」这条链不放进核心路径；「读 + 标注 + 叠加译文」这条链可以全用宽松许可组件搭。
2. **「回写双语 PDF」是三条路线里最贵最脆的**：BabelDOC 自己承认 line/table/跨页跨栏未支持、大页面跳过、作者区会合段；pdf2zh 的 OCR 只针对白底扫描件；zotero-pdf2zh 的 FAQ 大半是失败模式（重影、字体、DLL、端口冲突）。→ **不自研**。
3. **保版式的最优解是「原文视图完全不动，译文在旁边」**：版式保真 100%（像素级），实现成本最低，失败模式最少（翻译挂了只是右边缺一段，左边永远可读）。
4. **PDF 高亮必须靠文本层/quote，不能存像素坐标**：PDF 在浏览器里是 canvas，没有 DOM 文本；坐标随缩放/旋转重算。Hypothesis 的成熟做法是四选择器降级链：`quote(exact+prefix+suffix)` → `position(全局字符偏移)` → `rect(归一化 0..1)`，且**强制 quote 校验**，position 仅作加速。跨页选择明确不支持（要拆条）。
5. **「选中即问」形态已被验证**（Readwise Ghostreader），但**「原文视图 + 译文流视图按段落对齐同步滚动」没有可用的开源实现** —— 这是我们要自研的核心难点，也是差异点。
6. **上千页必须「结构化骨架 + 混合检索」**：纯向量 RAG 会漏 `TS-999`、`C9-26` 这类精确串，必须 BM25/关键词能命中；所有召回结果必须带 `(page, quote)` 才能跳回原文。这直接决定知识库的产物形态 —— 也正好和你 RDMA 那套 page-anchored KB 一致。

---

## 3. 总体架构

一个 bundle，两半边，三层：

```
┌──────────────────────────── DSH 页面（同源 http://127.0.0.1:61078）────────────────────────────┐
│  主列：AI 对话（原生）                     │  右侧栏：阅读器 tab（我们的 Client 半边）           │
│  · 提问「C9-26 要求什么」                  │  ┌──────────────┬──────────────┐                   │
│  · 工具卡片：kb_build 进度 / 检索命中      │  │ 原文页（图） │ 译文列（块级）│  ← 双栏对照       │
│  · 回答里带 (p.342, C9-26) 可点击          │  │ + 自绘文本层 │ 逐段对齐      │                   │
│                                            │  └──────────────┴──────────────┘                   │
│                                            │  选区浮条：翻译 / AI解释 / 高亮 / 评论 / 复制条款号 │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
                    │  fetch /protocol-reader/api/*   （同源，带 token）
┌───────────────────▼──────────────── DSH Host（我们的 Host 半边，Node）──────────────────────┐
│ 文档服务      docModel：PyMuPDF 抽页/词框/块 → 缓存；DOCX 走 officeKit 转 PDF              │
│ 翻译服务      ctx.llm 批量翻译块 + 缓存 + 术语表 + 逐块状态机                              │
│ 解释服务      协议语义模板 + 流式 SSE                                                      │
│ 标注服务      annotations.jsonl（quote/position/rect 三选择器 + 评论）                      │
│ 知识库服务    kb_build → 章节索引/图/表/条款/术语/正文，产物同 RDMA 那套                     │
│ Agent 工具    protocol_kb_build / protocol_doc / protocol_explain / protocol_annotate      │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 为什么是这个架构（4 个关键决定）

**决定 1：右侧栏 = 阅读器，主列 = 对话。**
已核实 `ctx.sidebarRightTabs.register()` 可以注册 `priority:'extension'` 的 tab 类型，接管 `.pdf/.docx` 地址；`ctx.sidebarRight.openResource()` 打开；右侧栏还支持 **split 成两个 dock pane**（一个放原文、一个放译文/标注/术语表都行）和 **floating panel**。所以「一屏协议一屏 AI」不用改 DSH 主界面，是插件的正常用法。

**决定 2（已确认）：PDF 渲染做两套实现，用 `PageSource` 抽象隔离。**
默认走 **A. Host 渲染**（PyMuPDF 出页图 + 我们自绘文本层），同时实现 **B. 前端 pdf.js**（Apache-2.0，官方 TextLayer）作为可选实现。

- 为什么 A 先做：我们本来就要在 Host 建一份「页/词/块」模型（翻译分块、知识库章节、标注锚点、检索位置都要它），**同一份模型同时喂阅读器和知识库，只建一次**；词框是自己的 → 高亮矩形、选区→字符偏移、段落↔页面映射全变成查表，不用移植 Hypothesis 那套 PDF.js 内部胶水。代价是需要本机 python（**你机器已装 PyMuPDF 1.25.2**）。
- 为什么 B 也要：不依赖 python、缩放更清晰、扫描件与矢量图的观感更接近原生预览；离线/换机器时不至于不可用。
- 隔离手段：渲染层只依赖一个窄接口，两种实现等价可换：

```ts
interface PageSource {
  readonly docId: string; readonly pages: number
  pageImage(p: number, dpi: number): Promise<ImageBitmap>          // A: HTTP 取 PNG；B: canvas 直接画
  pageModel(p: number): Promise<PageModel>                          // words[] + blocks[]（归一化 0..1）
  selectionToRange(): { page, startWord, endWord, quote } | null    // 两种实现的选区→锚点换算
  rectsOf(range): Rect[]                                            // 归一化矩形，用于高亮/闪块
  destroy(): void
}
```

- 上游（双栏对照、标注、解释、检索）**只认 `PageModel`**，与渲染实现无关。→ 换实现不动业务代码。
- 差异与坑（已在调研中记录）：B 的文本层空白与抽取文本不一致（Hypothesis 用 stripSpaces+NFKD 兜底）、`<br>` 会让 `Range.toString()` 带换行（统一 br→空格）、跨页选择要拆条。这些在 A 下不存在（我们自己排词框），所以 **B 的接入放到 P6**，不阻塞 MVP。

**决定 3：Client↔Host 用自定义 HTTP 路由，不用 typert `@Remote`。**
已核实 `ctx.webServer.register({kind:'prefix', path:'/protocol-reader', handler})`，页面同源相对 fetch 即可，且能流式（SSE）、能回二进制（PNG）。第三方包手写 `@Remote` 需要生成式 schema，成本高、易炸。

**决定 4：翻译自己接 `ctx.llm`，不用 `translator` 服务。**
`translator` 属于未安装的 `dsh-experimental-cot-translation-bundle`；而本机模型池很好（deepseek-v4.1-flash 300k ctx / 16 个模型可选）。自己接可以：批量 JSON 输出、术语表强约束、逐块状态与重试、成本统计。**翻译质量的关键不在模型，在分块与术语一致性**。

---

## 4. 关键技术设计

### 4.1 文档模型（Document Model）—— 一切的地基

PyMuPDF 一次抽取，落一份 `doc.json + pages/pNNNN.json`：

```jsonc
// doc.json
{
  "docId": "sha256:…", "path": "C:/…/IB_Specification_Vol1….pdf",
  "extractVersion": "pymupdf-1.25.2/v1",   // 抽取算法版本，变了就重锚
  "pages": 1981,
  "pageSize": [[612, 792], …],
  "outline": [{"level":1,"title":"Chapter 9: …","page":301}, …],  // PDF 书签
  "tocPrinted": {…},                        // 印刷版目录（无书签时的兜底）
  "fonts": {…}, "hasTextLayer": true
}

// pages/p0301.json
{
  "page": 301,
  "words": [ {"i":0,"t":"9.6.1.5","x":0.11,"y":0.42,"w":0.07,"h":0.012}, … ],  // 归一化 0..1
  "blocks": [ {"id":"b0412","type":"para","rect":[…],"wordFrom":0,"wordTo":37,
               "text":"…","textNorm":"…", "chapter":"ch09","section":"9.6.1.5"} ],
  "headerFooter": {"top":[…],"bottom":[…]}   // 按 y 聚类 + 与邻居页比对识别，抽掉后不进正文
}
```

要点：
- **词框归一化**到页宽高的 0..1（研究结论 4）：渲染时 `× page.clientWidth`，缩放永不失效。
- **页眉页脚/行号**用「跨页重复 + 位置聚类」判定（RDMA build_kb.py 里已验证可行，用 CLIP 区域的做法可升级为通用判定）。
- **断词合并**沿用你 `build_kb.py` 的启发式（`limita-`+`tion`→`limitation`，但保留 `Send-Queue-`+`Drain`），存 `textNorm` 供检索与翻译，`text` 保留原样供展示。
- `blocks` 是**翻译单元 + 对齐单元 + KB chunk 单元**，一切以 block id 为轴。

### 4.2 阅读器渲染与交互

页面 = `<img src="/protocol-reader/api/page?...&dpi=144">` + 覆盖层：
- **文本层**：每个 word 一个绝对定位 `<span>`（`color:transparent`，尺寸按词框、字号按词高推算）→ 原生选中、复制、双击选词。选中后由 `Range` → `span[i].dataset.wordIndex` 得到 `[startWord,endWord]`，**这就是锚点**。
- **高亮层**：annotation 的 rect 数组 → 半透明 div；点击命中 → 右侧面板展开评论。
- **段落块层**：hover 时块边框淡显，点击块 → 触发「译这一段 / 解释这一段」。
- 缩放：50%–300%；页图按 `dpi = 144 × zoom` 请求，Host 端缓存 `(docId, page, dpiBucket)`，桶化成 144/216/288 三档避免缓存爆炸。
- 大纲：`outline` → 左内侧可折目录树，点击跳页并高亮命中行（复用 `find_heading` 的思路）。
- 检索：`/api/search?q=` → Host 在 `pages_clean` 或 FTS 上搜，返回 `(page, wordIndex, snippet)` → 点结果跳页并高亮。

### 4.3 翻译：两档并存（研究结论 3 的落地）

**(a) 双栏对照（主形态，版式 100% 保真）**
- 左：原文页（上节）。右：按 block 顺序的译文流，**块 id 对齐**。
- 滚动同步：左页 N 的 block 集合 ↔ 右侧这些 block 的 DOM 节点；双向同步用「可见块中位数」对齐，避免像素级漂移。
- 右侧每块可 hover 反查左侧（flash 该块 rect），左侧点块右侧滚到该块。
- 译文不完备时显式标注：`pending`（灰骨架）、`failed`（红条 + 重试按钮，**绝不静默回退原文** —— 这是 zotero-pdf2zh 的最大体验坑）。

**(b) 选区即时翻译（补充形态，按需付费）**
- 选中 → 浮条 → 「翻译」→ 局部 popover（不动版式）→ 也可「发到对话」让 AI 接着聊。
- 悬停翻译默认关闭（研究结论：误触 + 限流），做成可开开关。

**翻译管线**
```
blocks(第 i 页区间) → 过滤（页码/页眉/纯符号/代码块）
  → 分批（每批 20–40 块，JSON in/out，带 document 标题+章节路径作 context）
  → ctx.llm.stream（并发 3，超过就排队；AbortSignal 贯穿）
  → 校验（块数一致、id 回填、长度异常检测）→ 失败块单独重试 1 次 → 仍失败标 failed
  → 写 translate/<lang>.jsonl（每行 {blockId, textSha, target, model, text, status, ts}）
```
- **缓存键 = sha1(textNorm) + targetLang + model + glossaryVersion**：重读/换设备/重装都不重复付费；改术语表自动失效对应块。
- **成本量级**（1000 页 ≈ 40–60 万英文词）：一次性全译约 60–90 万 input token + 同量级 output；用 v4.1-flash 走全量是可接受的（且可断点续跑）。
- **术语一致性**：`terms-zh.tsv`（你 RDMA 里那 190 条就是模板）作为强约束注入 prompt，并要求模型对表内词强制用给定译法；表外术语由模型给出后累积进「候选表」，用户确认后入表。
- 协议专用硬规则：条款号（`C9-26`/`9.6.1.5`）、状态码、字段名、`shall/should/may` 的强制程度**原样保留英文**，译文里用「应/宜/可」并保留原词括注。

### 4.4 标注：三选择器降级链（研究结论 4 的落地）

```jsonc
{
  "id": "a_01J…", "docId": "sha256:…", "extractVersion": "pymupdf-1.25.2/v1",
  "createdAt": "…", "updatedAt": "…", "author": "user|agent",
  "pageIndex": 300,
  "selectors": {
    "quote":    { "exact": "The responder shall…", "prefix": "≤32", "suffix": "≤32" },
    "position": { "startWord": 137, "endWord": 168 },          // 我们的主锚（词框模型下最稳）
    "rects":    [[0.11,0.42,0.98,0.45],[0.11,0.46,0.72,0.49]]  // 归一化，仅用于渲染/兜底
  },
  "color": "yellow", "comment": "对比 C9-27 看",
  "translation": null
}
```

重锚顺序（读的时候）：`position` 命中且 `quote` 校验通过 → 接受；否则在 `position ±2 页` 内去空白搜 `quote` → `shifted`；再不行用 `rects` 找 IoU 最高的词序列 + quote 校验 → 仍不行 → **标记 orphaned** 并收进「失效标注」列表（绝不静默丢弃）。

存储：`<kbDir>/annotations.jsonl`（append-only 事件：`create/update/delete/comment`），好处是 Agent 能直接读、你能 diff、坏了好恢复。

交互：选区浮条（`翻译｜AI解释｜高亮▾｜评论｜复制条款号`）+ `右键菜单`。评论 → 右侧面板列表（按页/按时间/按颜色过滤），点条目跳页。
> 「右键」在阅读器自绘区域内完全自由（不依赖宿主 contextMenu），这是自绘 body 的一个额外收益。

### 4.5 AI 解释：协议语义模板（差异化）

不是「解释一下这段话」，而是结构化输出（可折叠卡片）：

```jsonc
{
  "plain": "一句话白话",                       // 必出
  "clauseType": "requirement|recommendation|permission|definition|rationale|test",
  "obligation": { "subject": "requester", "verb": "shall", "strength": "mandatory" },
  "conditions": ["若 CQE 的 syndrome 非零", "…"],
  "crossRefs": [{"ref":"9.6.1.5","page":301},{"ref":"C9-26","page":342}],
  "terms": [{"en":"Reliable Connection","zh":"可靠连接","page":12}],
  "ambiguities": ["原文未定义 timeout 起点"],
  "next": ["9.6.1.6 描述状态机转移"]           // 建议下一步读哪
}
```
- 提示词里带：**本文档的术语表 + 该段所属章节路径 + 相邻块**（这就是「阅读器里的 explain」比通用聊天强的地方 —— 上下文是精确的、有界的）。
- `crossRefs` 自动在文内检索验证页码，**每条交叉引用都可点击跳转**。
- 「追问」按钮把 `(page, quote, 你的问题)` 打包成一条消息发进主列对话（走 DSH 正常会话，不另造聊天）。

### 4.6 知识库：把你 RDMA 那套产品化

产物目录（沿用并扩展你的 `doc/kb/vol1r1.4`）：

```
<kbRoot>/<docSlug>/
  doc.json                 # 指纹、页数、抽取版本、outline
  pages/pNNNN.json         # 词/块模型（阅读器 + 翻译共用缓存）
  pages_clean/pNNNN.txt    # 正文纯文本（抽掉页眉页脚/行号）
  chapters/ch09_*.txt      # 带 [[p.NNNN]] 页锚的章节正文
  toc.tsv / figures.tsv / tables.tsv / rules.tsv / glossary.tsv / terms-zh.tsv
  blocks.jsonl             # 块索引：blockId → page/bbox/section/textSha
  translate/zh.jsonl       # 译文缓存
  annotations.jsonl        # 标注
  index/                   # SQLite FTS5（关键词）+ 可选向量
  REPORT.md                # 构建校验报告（页锚自洽率、抽检命中率、已知限制）
```

相比 RDMA 现状的**升级点**：
1. 不写死 `FIRST_CONTENT_PAGE=73`、`CLIP=Rect(45,70,575,727)`、`range(84,101)` 这类常量 → 全部改成「探测」：页眉页脚靠跨页重复检测、目录靠 outline/印刷目录双路、术语表靠「粗体词条」样式特征 + 章节定位。
2. `rules.tsv`（`C9-26` 这类条款）的识别改成可配置正则族（`C\d+-\d+`、`o\d+-\d+`、`§x.y`…），并按文档 profile 存起来（不同标准不同格式）。
3. 新增 `blocks.jsonl` + `index/`（FTS5），让 Agent 的检索从「grep 全文」升级为「BM25 + 章节前缀 + 精确条款号」。
4. 新增 `REPORT.md` 的量化校验（你已经有了：页锚自洽 1980/1980、抽检 19/19），保留并自动断言。

**Agent 侧工具**（这是「建知识库」真正产生价值的地方）：

| 工具 | 作用 | 为什么这样设计 |
|---|---|---|
| `protocol_kb_build(path, opts)` | 建/增量重建知识库，返回 REPORT 摘要 | 用户一句话即可；进度走工具卡 |
| `protocol_doc(docId, op, args)` | `op ∈ search/section/page/fig/table/rule/term/refs`，一次调用一个动作 | 模仿你的 `kb.py` CLI，模型学一次就会用；结果**恒带 page 锚** |
| `protocol_explain(docId, page, range, question?)` | 结构化解释（同 4.5） | 与 UI 共用同一实现 |
| `protocol_annotate(docId, op, …)` | 列/加/改标注 | 让 AI 能「边读边记」，也能读你标的 |
| `protocol_translate(docId, range)` | 按需翻译（命中缓存优先） | 避免模型自己「顺手翻译」失真 |

配套：
- `systemPrompt.section()` 注入 ~200 字工作流说明（本 profile `tool-skill` 是 disabled，**不要靠 skill 承载说明**）。
- 工具结果里给「可在阅读器中打开」的地址，配合 client 的 `tool.call.toolview` 渲染「打开阅读器 / 跳到 p.342」按钮（调用 `ctx.sidebarRight.openResource`）。

---

## 5. 交付物与目录结构

```
C:\xiaojinxing\AI_Project\DSH 插件\协议文献阅读器\
  package.json                 # name: @local/dsh-protocol-reader, dsh.bundle + dsh.client
  cordis.patch.yml
  index.js                     # Host half（可用 TS 编译产物；先写 JS）
  client.js                    # Client half（esbuild 打包产物，含 React 外置 require）
  client.reader.js             # 可选懒加载 chunk（重渲染逻辑）
  src/host/*.js                # docModel / translate / explain / annotate / kb / routes / tools
  src/client/*.jsx             # ReaderTab / PageView / TextLayer / Bilingual / AnnotLayer / Panels
  py/docmodel.py               # PyMuPDF 抽取（输出 doc.json + pages/*.json）
  py/kb_build.py               # 知识库构建（由 RDMA build_kb.py 泛化）
  py/requirements.txt          # pymupdf>=1.25
  locale/{zh,en}.json          # meta.title/meta.description（Plugin Manager 展示）
  icon.svg  docs/DETAIL.md     # 插件详情页
  docs/PLAN.md  docs/research/…# 本方案与调研
  build.mjs                    # esbuild：src/client → client.js（纯 JS，无运行时 JSX）
```

构建：`node build.mjs`（esbuild 打包；`react` 走 `external` + `require('react')`，其余（zustand 之类如需要）一律内联）。**不引入 UI 组件库**（`practices.md` 明令：不许 require DSH 的 client 基础包），控件自己写、只用 `--dsw-alias-*` 主题 token。

---

## 6. HTTP API（契约草案）

统一前缀 `/protocol-reader`，`x-pr-token` 校验（启动时随机生成，`tapIndex` 注入页面）。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/doc?path=` | 打开/确保模型已建（返回 docId、页数、outline、缓存状态） |
| GET | `/api/page?doc=&p=&dpi=` | 页 PNG（强缓存 `ETag`=docId+dpi+p） |
| GET | `/api/model?doc=&from=&to=` | 页词/块模型（JSON，批量） |
| POST | `/api/translate` | `{doc, blocks[]}` 或 `{text}` → 译文（SSE 流式可选） |
| POST | `/api/explain` | 选区 → 结构化解释（SSE） |
| GET/POST | `/api/annotations` | 列表 / 增删改（写 `annotations.jsonl`） |
| GET | `/api/search?doc=&q=` | 检索 → `(page, wordIndex, snippet)` |

错误约定：`{code, message, hint}`，UI 显示 hint（例如「此 PDF 无文本层，请先 OCR」）。

---

## 7. 分阶段计划

| 阶段 | 内容 | 验收 | 预估 |
|---|---|---|---|
| **P0 骨架** | bundle 三件套 + client 注册 tab 类型接管 .pdf + Host 路由 echo + 插件图标/详情页 | 点聊天里的 PDF 路径 → 右栏出现我们的 tab（不是内置预览），显示路径 | 0.5–1 天 |
| **P1 能读** | `py/docmodel.py` + 页图/模型路由 + PageView（图 + 词层）+ 翻页/缩放/大纲/检索 | 1981 页的 IB Vol1 流畅翻、能选中复制、目录跳转正确 | 2–3 天 |
| **P2 能翻** | 块模型 + 批量翻译管线 + 缓存 + 双栏对照 + 滚动同步 + 选区即时翻译 | 任选一章：左边原文不动、右边逐块对齐可读，失败块有红条可重试 | 3–4 天 |
| **P3 能标** | 选区浮条 + 高亮/评论 + `annotations.jsonl` + 列表面板 + 重锚降级链 | 关掉重开、换缩放，高亮位置不漂；跨页选择自动拆两条 | 2 天 |
| **P4 能解释** | 协议语义模板 + SSE 流式 + 交叉引用可跳 + 「发到对话」 | 选中一段 `shall` 条款 → 卡片出主体/条件/交叉引用/歧义 | 1–2 天 |
| **P5 知识库** | `kb_build.py` 泛化 + tools + systemPrompt + 工具卡按钮 | 一句话建库；问「C9-26 要求什么」→ 答案带 p.342 且点击可跳 | 2–3 天 |
| **P6 打磨** | DOCX（officeKit→PDF）+ **PageSource-B（前端 pdf.js）接入** + 术语表确认流 + 多文档/多版本 + 成本面板 | docx 可读可标；pdf.js 实现下高亮不漂；术语表生效 | 2–4 天 |

**MVP = P0+P1+P2+P3**（约 1.5 周），已经是一个能日常用的「双语对照 + 高亮评论」阅读器；P4/P5 是把它变成「学习工具」的两步；P6 里的 pdf.js 是「去 python 依赖」的保险。

> 已确认的选型：① 渲染两条都做（`PageSource` 抽象，A 先行、B 在 P6）；② 译文以双栏对照为主、选区即时翻译为辅；③ 知识库沿用并升级 RDMA 目录结构（不做另起一套向量库，向量仅作可选增强）。

---

## 8. 风险与对策

| 风险 | 概率 | 影响 | 对策 |
|---|---|---|---|
| Client 半首次跑通成本高（非 ESM、无 JSX、seed 表未知项） | 高 | 阻塞 P0 | P0 先做「最小可见」验证；把 bundle 模板先装一次跑通再写业务 |
| 页图带宽/内存（1981 页） | 中 | 卡顿 | 只渲染视口 ±1 页；磁盘缓存 + ETag；三档 DPI；`<img decoding=async>` |
| 段落切分不准 → 双栏错位 | 中高 | 体验差 | 用 `blocks`（PyMuPDF 自带块）+ 标题/条款号规则切分；对齐以「页」为锚，错位只影响单页；UI 明示块号 |
| 翻译成本失控 | 中 | 钱包 | 默认「按章翻译」+ 缓存 + 显式成本预估；不默认全量 |
| 无文本层 PDF（扫描件） | 中 | 功能不可用 | 打开即检测并提示，Phase 6 再接 OCR（外部 sidecar，不内置） |
| PyMuPDF AGPL | 低（自用） | 若将来分发 | 隔离成独立 python 进程（已是）；若要分发改 `pypdfium2`(Apache/BSD) |
| Host 路由被本机任意进程调用 | 低 | 信息泄露 | token + 仅 loopback + 只读文档路径白名单（限 kbRoots 内） |
| 内置预览被我们接管后，用户想用原生的 | 低 | 回退困难 | tab 右键菜单加「用内置预览打开」，或 guide 里留入口 |

---

## 9. 选型状态与剩余待确认项

### 9.1 已确认（2026-12-08）

| 项 | 决定 |
|---|---|
| PDF 渲染 | **两条都做**，`PageSource` 抽象；A（PyMuPDF 页图 + 自绘文本层）先行，B（前端 pdf.js）在 P6 接入 |
| 译文形态 | **双栏对照为主**（版式零风险）+ **选区即时翻译为辅**；不做「回写双语 PDF」 |
| 知识库 | **沿用并升级 RDMA 目录结构**（pages/chapters/toc/figures/tables/rules/glossary/terms-zh + REPORT.md，新增 blocks 与 FTS）；向量检索仅作可选增强 |
| 当前动作 | 先评审计划，暂不动代码 |

### 9.2 还需要你确认的细节（不阻塞评审，进 P1 前给答复即可）

1. **默认译文语言**：简体中文？是否要保留「原文关键术语括注」的双语混排风格（推荐，读协议更安全）。
2. **默认模型**：翻译/解释默认跟随会话模型（`deepseek-v4.1-flash`）？还是固定一个更便宜的（如 `deepseek-flash`）做翻译、贵的做主解释？**建议：翻译用 flash，解释用会话模型。**
3. **知识库放哪**：默认 `<文档同目录>/kb/<docSlug>/`（和 RDMA 一致）？还是集中到 `~/.dsh/protocol-reader/`？**建议：跟随文档，便于你直接 grep/diff。**
4. **术语表来源**：先复用 RDMA 的 `terms-zh.tsv`（190 条 IB 术语）作为 v1 种子？其它协议另建表。
5. **标注是否要给 AI 写权限**（AI 可以自己加高亮/评论）？建议开放但标注 `author:agent` 并在 UI 上区分颜色。
6. **是否需要「多版本对照」**（IB Vol1 r1.3 / r1.4 / r2.0 同屏 diff 条款变化）——这是你 RDMA 目录里天然有的场景，但工作量不小，建议放 P7。

---

## 10. 附：与你 RDMA 项目的对应关系（可直接复用）

| RDMA 现有 | 新插件 | 动作 |
|---|---|---|
| `doc/kb/build/build_kb.py`（708 行） | `py/kb_build.py` | 去掉硬编码常量，参数化文档 profile；新增 blocks/FTS |
| `doc/kb/vol1r1.4/kb.py`（CLI 查询） | `protocol_doc` 工具 | 每个子命令 → 一个工具 op；输出格式保持「带 page 锚」 |
| `pages/ pages_clean/ chapters/ toc.tsv figures.tsv tables.tsv rules.tsv glossary.tsv terms-zh.tsv` | 同名 | 直接沿用，外加 `blocks.jsonl` / `translate/` / `annotations.jsonl` |
| `REPORT.md`（页锚自洽、抽检） | 同名 | 保留为构建验收断言 |
| `render/p0301-120.png`（按需渲页） | `/api/page` + 磁盘缓存 | 升级为 HTTP + 三档 DPI + ETag |
