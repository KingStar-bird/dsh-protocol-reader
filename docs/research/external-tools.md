# 外部同类产品 / 开源项目调研报告

> 目标：为 DeepSeek Harness（DSH）插件「协议文献阅读器」做外部情报收集。
> 场景：英文标准协议文档（PDF/DOCX，上千页），需要 ① 协议知识库构建 ② 实时翻译（悬停/选中 + 侧栏，或左右分屏双语对照且保持版式）③ 高亮标注与评论 ④ AI 解释选中文本。
>
> 本报告**只做联网调研，不涉及任何 DSH 插件代码或配置改动**。
> 方法论：优先抓取 GitHub `raw` 的 README / LICENSE / 关键源码文件与厂商公开文档。GitHub 网页版正文被导航栏挤占而截断，因此以 `raw.githubusercontent.com` 与 `api.github.com` 为主。
> 每条结论后附来源 URL；**未能从页面确认的信息一律标注"未确认"，不臆造数字**（包括 star 数）。

---

## 0. 抓取记录（成功 / 失败）

| 目标 | 结果 | 说明 |
| --- | --- | --- |
| `immersivetranslate.com` | ❌ HTTP 403 | 站点 WAF 返回「访问受限」，无官方文档正文 |
| `github.com/immersive-translate/immersive-translate` | ⚠️ 部分 | 网页版正文被导航截断；改抓 raw `README.md` / `INSTALLATION.md` 成功 |
| `old-immersive-translate`（旧开源版） | ✅ | `README.md` 404（分支/路径不存在），改用 API 取仓库元数据成功 |
| `funstory-ai/BabelDOC` | ✅ | raw `README.md` + `LICENSE` |
| `Byaidu/PDFMathTranslate` / `PDFMathTranslate/PDFMathTranslate` | ✅ | raw `README.md` + `LICENSE`（README 已迁至组织仓库） |
| `windingwind/zotero-pdf-translate` | ✅ | raw `README.md` |
| `guaguastandup/zotero-pdf2zh` | ✅ | raw `README.md`（内容极长，含完整 FAQ） |
| `hypothesis/client` | ✅ | raw `README.md`、`src/annotator/anchoring/{types,html,pdf}.ts` |
| `web.hypothes.is` | ❌ 抓取失败（TypeError: fetch failed） | 以 client 源码 + h 服务端仓库替代 |
| `mozilla.github.io/pdf.js` + `src/display/text_layer.js` | ✅ | 首页短，机制以源码为准 |
| `code.visualstudio.com` Copilot 文档 | ⚠️ 截断 | 返回内容仅剩文档导航目录，无法确认 "Explain" 正文 → 不采用为证据 |
| `readwise.io/read` | ✅ | 产品页（Ghostreader 等） |
| `ahrm/sioyek` | ✅ | raw `README.md` |
| `anthropic.com/news/contextual-retrieval` | ✅ | 重定向至 `/research/contextual-retrieval`，正文完整 |
| `pymupdf/PyMuPDF`、`opendatalab/DocLayout-YOLO` | ✅ | 经 GitHub API 取许可证元数据 |

---

## 1. 逐项目分析

### 1.1 沉浸式翻译 Immersive Translate（浏览器双语翻译）

**解决什么问题**：在不离开原文页面的前提下，把外文网页/文档变成中英（或多语）双语对照阅读。

**事实（来自 README）**
- 主要功能分四类入口：**整页翻译、划词翻译、鼠标悬停翻译、输入框翻译**；文档侧支持 **PDF、EPUB、TXT、HTML、字幕文件**，且「PDF 翻译可保留原有排版，方便对照阅读」。
- 另有视频/会议字幕、图片与漫画翻译；翻译服务可选引擎或自定义 API，部分服务支持术语库、领域设置与「上下文翻译」。
- 隐私说明：请求走加密通道；在官方翻译服务范围内内容不用于模型训练，处理与保留规则随功能而变。
- **仓库不含源码**：README 明确「沉浸式翻译并非开源软件，本仓库不包含本软件的源代码」，仓库仅用于发布 Release 与收集 Issue；旧开源项目已于 2023-01-17 归档。
  - 来源：<https://github.com/immersive-translate/immersive-translate>（raw README）

**旧开源版（`old-immersive-translate`）事实**
- 是 `FilipePS/Traduzir-paginas-web` 的 **fork**，许可证 **MPL-2.0**，`archived: true`，最后一次 push 为 2023-01-16，默认分支 `main`；仓库描述为「bilingual simultaneous display and translation of only the important content」。
  - 来源：<https://api.github.com/repos/immersive-translate/old-immersive-translate>
- 说明：**当前商业版无可复用代码**；若要参考其"段落级双语注入"思路，只能从 fork 上游 `Traduzir-paginas-web`（MPL-2.0）间接了解，而其上层产品化逻辑（术语库、上下文、PDF 引擎调度）不在公开代码中。

**技术路线（可从生态关系推断的部分）**
- 其 PDF 保版式翻译能力对应 **BabelDOC**：BabelDOC README 明确把「Online Service」指向 **Immersive Translate - BabelDOC**（`app.immersivetranslate.com/babel-doc/`），并说明 BabelDOC 由 funstory.ai 团队维护、由沉浸式翻译赞助贡献者奖励。
  - 来源：<https://github.com/funstory-ai/BabelDOC>（raw README）
- 网页侧数据流（行业通行做法，结合旧版 fork 上游可确认的量级）：DOM 遍历 → 按块（段落/标题/列表项）切分 → 批量请求翻译 → 把译文节点**插入到原节点之后**（双语对照）；悬停/划词则是绕过整页流程的**按需单块请求**。

**对 DSH 可复用的点**
1. **四种触发入口的分层设计**（整页 / 划词 / 悬停 / 输入框）是经过市场验证的交互分层，可直接映射为：预翻译全文（整页档）+ 选中翻译（划词档）+ 悬停预览（低干扰档）。
2. 「保留排版以便对照阅读」是核心卖点 → 说明**用户对"版式不变"的敏感度高于"译文排版精美"**，这直接支持我们选"分屏左右对照（原文 PDF 不动）"而不是"重排回写"。
3. 术语库 + 领域设置 + 上下文翻译三项，是协议文档场景的刚需（协议里同一个词有法定译法），应在插件设计中显式建模。

**缺陷 / 坑**
- 闭源，无法审计翻译调度、缓存、分块策略；无法复用代码，只能借鉴交互。
- 官网 `immersivetranslate.com` 对非浏览器 UA 直接 403，文档不可程序化获取 → 若后续需要其行为细节，只能人工查阅。
- 整页双语注入在**重排型页面**（虚拟列表、无限滚动）上易错位，这也是它需要"PDF 走 BabelDOC 独立管线"的原因：网页 DOM 注入方案不能直接平移到 PDF。

---

### 1.2 BabelDOC（PDF 保版式翻译的库）

**解决什么问题**：把 PDF（尤其学术论文）翻译成目标语言，并**保留原始版面**，输出单语或双语 PDF，供其他程序嵌入。

**定位与 API**
- 自我定位为「PDF scientific paper translation and bilingual comparison **library**」，「Mainly designed to be embedded into other programs」。
- 提供 CLI 与 Python API，但**明确警告所有 API 视为内部 API、不建议直接使用**；推荐调用 `pdf2zh next` 的 `high_level.do_translate_async_stream`。
  - 来源：<https://github.com/funstory-ai/BabelDOC>（raw README）

**技术路线与数据流（README 中最有价值的部分）**
- 解析与渲染**两阶段分离**，且中间产出**中间表示（IR）**，管线为插件化（可换模型、换 OCR、换渲染器）。
- 明确对比了三条路线，这是本报告最重要的架构结论之一：
  1. **Mathpix 类**：解析成结构化格式（如 XML），再按**单栏阅读顺序**（如 `layoutreader`）重排 → 「The bad news is that the original structure lost.」
  2. **Adobe PDF Parser 类**：转 Word 保留结构，但「somewhat expensive」，且 Word/PDF 都不适合移动端阅读。
  3. **BabelDOC 自己的路线**：解析 → IR → 渲染回 PDF（或其它格式），从而**同时保留结构与输出形态**。
- 关键依赖：`pdfminer.six`（解析）、`PyMuPDF`（合成/操作）、`DocLayout-YOLO`（版面检测）、Rust 扩展 `babeldoc._rust_il`（构建需 `maturin==1.15.0` + Rust `1.100.1`）；相关方案点名 `layoutreader`（阅读顺序）与 `Surya`（版面结构）。
- OCR：三态 `ocr_mode = auto/on/off`。`auto` 下按段落分类扫描页/OCR 文本层，若抽检页中 ≥80% 为无可识别文本的扫描页则抛 `ScannedPDFError`；`ocr-workaround` 会「在译文下方加白色矩形覆盖原文并把文字强制设为黑色」，且假设**纯白底 + 纯黑字**。
- 术语表：支持 CSV（`source,target[,tgt_lng]`）+ **自动术语抽取**（可关闭）。

**双语对照的两种版面形态（对交互设计直接有用）**
- 默认：**原文与译文同页并排**（side by side on the same page）。
- `--use-alternating-pages-dual`：**原文/译文交替分页**。
- `--dual-translate-first`：译文页在前；`--no-dual` / `--no-mono` 控制只出单语或只出双语。
  - 来源：同上 README（PDF Processing Options 一节）

**自认的质量与缺陷（README 原文，务必引用）**
- Roadmap 未完成项：line support、table support、**cross-page/cross-column paragraph support**、更高级排版、outline。
- Known Issues（4 条原文）：
  1. 作者区与参考文献区解析错误，翻译后被**合并成一段**；
  2. 不支持线条（Lines are not supported）；
  3. 不支持首字下沉（drop caps）；
  4. **大页面会被跳过**（Large pages will be skipped）。
- 1.0 的质量目标仍是"待达成"：layout error < 1%、content loss < 1%。

**许可证**：**AGPL-3.0**（`LICENSE` 文件为标准 AGPLv3 全文，版权声明为 "BabelDOC is library for ultimated document translation solution. Copyright (C) 2024 funstory.ai limited"）。
- 来源：<https://github.com/funstory-ai/BabelDOC/blob/main/LICENSE>

**对 DSH 可复用的点**
- 「解析 → IR → 渲染」三段式是唯一能同时满足"版式保真"和"可二次加工"的架构；如果 DSH 需要自研，IR 应作为**一等公民**（它同时也是知识库切块、标注锚定、AI 解释的共同底座）。
- 「同页并排 vs 交替分页」两种 dual 形态说明：**并排更适合屏幕阅读，交替分页更适合打印**。我们要做"左右分屏对照"，本质上是把"同页并排"提升为"两个视图同步滚动"。
- 术语表 CSV 格式（source/target/tgt_lng）可直接沿用为协议术语库的存储格式雏形。

**坑**
- 依赖极重且敏感：Rust 工具链 + ONNX 模型 + 字体资源；渲染结果随 PyMuPDF 小版本变化（见 1.5 的固定依赖组合）。
- 目标场景窄：README 自述「currently mainly focuses on English-to-Chinese translation」，其它语向未测试。
- 作者区/参考文献区合段 + 跨页跨栏未支持 → **协议文档里最常见的"跨栏条款""跨页表格"正好是它的软肋**。

---

### 1.3 PDFMathTranslate / pdf2zh（保版式翻译的 CLI/GUI/服务化实现）

**解决什么问题**：给非程序员一个开箱即用的"PDF 翻译且保留公式、图表、目录、注释"的工具，并同时输出单语版与双语版。

**事实**
- 自我描述：`[EMNLP 2025 Demo] PDF scientific paper translation with preserved formats`；保留 **公式、图表、目录、注释**；提供 CLI / 交互式 GUI / Docker / **MCP** / Zotero 集成。
- 输出：默认在当前目录生成 `example-mono.pdf`（单语）与 `example-dual.pdf`（双语）。
- 论文已被 EMNLP 2025 System Demonstrations 收录（ACL Anthology `2025.emnlp-demos.71`），摘要自述为「the world's first open-source software for translating scientific documents while preserving layouts」。
  - 来源：<https://github.com/PDFMathTranslate/PDFMathTranslate>（raw README）

**技术路线（README "Technical Details" 一节）**
- 版面分析：`DocLayout-YOLO` 的 ONNX 模型（`wybxc/DocLayout-YOLO-DocStructBench-onnx`），可 `--onnx` 换自定义模型；文档提取致谢 MinerU；解析 `pdfminer.six`；合成 `PyMuPDF`；多语言字体 `Go Noto Universal`；支持**字体子集化**（`--skip-subset-fonts` 可关）。
- 三档速度/精度模式：
  - **fast**（默认，v1 内核）；
  - **precise**（v2 内核，实验，需 `pdf2zh_next` 子模块，`--mode precise`）；
  - **ultrafast**（`--ultrafast`）：用 `pdf-inspector` 的原生文本坐标做**启发式版面**，跳过 ONNX 与 OCR；代价是**跳过字体子集化，输出 PDF 更大**；且不能与 `precise`/`--babeldoc`/GUI/server/`--onnx` 组合。
- OCR（实验）：对图片型页面跑本地 Tesseract（经 PyMuPDF，`pdf2zh[ocr]`），把 OCR 词**重组为段落**（合并折行与软连字符），译文以**源文本中位字号**起排并缩小以塞回原框；图表与独立公式不动；明确说明「initial implementation targets white-background scans」、部分扫描页会被跳过、手写与行内公式可能识别错误。
- 下游：提供 Python API 与 HTTP API；`--babeldoc` 可切到 BabelDOC 后端。
  - 来源：同上 README（4. Technical Details / 4.2 Downstream Development）

**许可证**：**AGPL-3.0**（`LICENSE` 为 AGPLv3 全文）。
- 来源：<https://github.com/PDFMathTranslate/PDFMathTranslate/blob/main/LICENSE>

**对 DSH 可复用的点**
- **三档模式**（ultrafast / fast / precise）是非常好的产品化范式：协议文档 1000+ 页，用户需要"先出一版粗译阅读，再对关键章节精译"。我们可以设计"快速结构化抽取（不翻译）→ 全文粗译 → 重点章节精译"三档。
- 「译文以源中位字号起排、缩小塞回原框」这个**自适应字号策略**是保版式排版的通用解，值得抄。
- 双输出（mono/dual）而非只有 dual：说明实际使用中**单语版才是主力阅读物，双语版是对照校验物**。
- MCP 模式（`--mcp` / `--mcp --sse`）说明这类能力有被 Agent 直接调用的先例——对 DSH 插件是强信号：**我们的翻译/解析能力最好也做成可被 DSH 工具层调用的接口**。

**坑**
- 上游分裂：`Byaidu/PDFMathTranslate` 是稳定版原始仓库，`PDFMathTranslate/PDFMathTranslate-next` 是带 WebUI 的 fork，README 明说后者「intended solely for development and does not address compatibility issues and is not designed for community-contributions」——**选型时必须明确跟哪个上游**。
- 模型首次下载依赖网络，README 甚至专门给出 `HF_ENDPOINT=https://hf-mirror.com` 的绕过方案，说明**首次使用体验是公认痛点**。
- OCR 只针对白底扫描件；表格/公式在 fast 模式下容易错。

---

### 1.4 Zotero：`zotero-pdf-translate`（划词/段落翻译覆盖层）

**解决什么问题**：在 Zotero 阅读器里读 PDF/EPUB/网页时，**选中即译**，译文走弹窗或条目侧栏，并能**把译文写进标注评论/笔记**。

**交互形态（README 事实，这是"覆盖层派"最完整的样本）**
- 选中文本 → 译文出现在**浮动弹窗**与**条目面板（item pane）**中（v0.2.0 起）。
- 高亮/下划线一段文本 → 译文被加入**annotation 的 comment**（v0.3.0）；可在侧栏改译文并点 `Update Annotation` 回写（v0.6.6）。
- 把"原文 + 译文"加入笔记（v0.4.0，需有活动笔记编辑器）。
- 标题翻译（右键 / `Ctrl+T`）、摘要翻译（v0.8.0）、**独立翻译窗口**（多引擎结果并排对比，v0.7.0）、单词走词典服务（v0.7.1）、**逐句翻译**（`shift`+`P`，仅 en→zh / en→en，v1.1.0）。
- **Concat 模式**：按住 `Ctrl/⌘` 时多段选中会拼成一次请求（v2.2.0）。
- 界面细节：可拖动分隔条调整原文/译文区域高度，**双击分隔条复位**；可配置结果字号（默认 12）与行高（默认 1.5）。
- 服务：默认 Google Translate，支持 20+ 服务（含 Google/Bing/DeepLX/DeepL/有道/百度/腾讯/阿里/火山/GPT/Gemini/Claude/Qwen-MT 等）。
  - 来源：<https://github.com/windingwind/zotero-pdf-translate>（raw README）

**关键洞察**
- 它**完全不做版式重排**：不解析版面、不回写 PDF，只在 PDF.js 的文本层之上做选区 → 取文本 → 请求翻译 → 渲染覆盖层。所以它能以很小的工程量覆盖任意 PDF（包括扫描件之外的绝大多数 PDF），代价是**必须联网/逐次请求**、无离线预读。
- 「译文写进 annotation comment」这个设计非常关键：**把翻译结果寄生在标注对象上**，复用了 Zotero 既有的标注存储/同步/导出体系，零额外数据模型。这与我们的"高亮标注 + 评论"需求高度同构。

**许可证**：**AGPL**（README `Disclaimer`: "Use this code under AGPL."）。
- 来源：同上 README；仓库 LICENSE 文件本次未单独抓取，以 README 声明为准。

**对 DSH 可复用的点**
- 弹窗 + 侧栏**双落点**：轻量看一眼用弹窗，需要精读/复制用侧栏常驻。我们的"悬停 → 浮层；选中 → 侧栏"就是这套。
- **Concat 模式**（多选拼接成一次请求）对协议文档极有用：条款常被拆成多条短列表，拼接后翻译质量明显更好。
- **译文附着在标注对象上**，是零成本实现"高亮 + 译文 + 评论"三合一的最佳数据模型。
- 独立多引擎对比窗口：协议术语敏感，用户会想比对两个引擎的译法 → 值得做成"同一段多译法对照"。

**坑**
- 逐次请求 = 无缓存时每次选中都产生费用与延迟；大文档通读体验差（没有全文预翻）。
- 只有段落级粒度，**无版式** → 表格与编号条款会丢失结构。
- 强依赖目标应用（Zotero）的阅读器 API，**不可平移**到独立应用。

---

### 1.5 Zotero：`zotero-pdf2zh`（双栏对照派）

**解决什么问题**：在 Zotero 里调用本机部署的 `pdf2zh` / `pdf2zh_next` 翻译 PDF，生成 mono/dual 附件，并解决"双栏论文怎么对照看"这个具体问题。

**架构（对 DSH 最有参考价值的工程形态）**
- **插件（Zotero 内的 JS）+ 本地 Python Server 进程**：`server.py` 默认监听 `127.0.0.1:8890`，插件通过 HTTP 调用；server 提供 `/health`、进度页（`http://127.0.0.1:8890` 可看配置、实时进度、历史记录与下载）。
- 翻译引擎与依赖被**固定到一组基线**：`pdf2zh_next==2.10.2` + `BabelDOC==0.7.1` + `PyMuPDF==1.28.2`；旧引擎 `pdf2zh==1.9.11` 需独立环境（要求 `PyMuPDF<1.25.3`），**两套环境不能混装**。
  - 来源：<https://github.com/guaguastandup/zotero-pdf2zh>（raw README）

**四个右键动作（交互设计的关键样本）**
| 动作 | 行为 |
| --- | --- |
| 翻译 PDF | 生成设置里选的默认产物（mono 或 dual） |
| 裁剪 PDF | 把 dual 页在**宽度 1/2 处裁开再上下拼接**，适合手机竖屏阅读 |
| 双语对照 compare PDF | 生成**左原文 / 右译文**的 PDF（等同 pdf2zh_next 的 `Left&Right` 模式） |
| 双语对照（裁剪后拼接） | 先把双栏 PDF **竖向裁成单栏**，再左右拼接 → 专治双栏论文 |

- 引擎对比表（README 原文）：旧版 `pdf2zh` 双语模式是**原文与译文交替分页（TB）**，不支持自定义字体以外的术语表/表格/OCR；新版 `pdf2zh_next` **默认 `Left&Right`**，支持自动术语提取、表格翻译、OCR 兼容模式。
- 来源：同上 README

**许可证**：**AGPLv3**（README 末节「开源协议与使用声明」明确，并援引第 13 条网络交互条款）。
- 来源：同上 README

**这是全篇最有价值的"坑"清单**（README FAQ 原文归纳，全部是真实失败模式）
1. **扫描件不能直接翻**：`Scanned PDF detected` → 必须先用 Adobe Acrobat Pro / ABBYY 等外部 OCR，本工具不做 OCR（新版只做"兼容处理"）。
2. **段落缺失**：失败时程序用**原文替换译文位置**以保证 PDF 能生成 → 表现为"部分段落没翻译"。
3. **重影/断行**：OCR 不准或 PDF 本身问题。
4. **首次使用卡在 10/100 不动**：在下载字体与模型；`assets download failed` 需换 with-assets 安装包。
5. **Bing/Google 限流**：并发必须降到 2 以下。
6. **DLL 初始化失败**：需 VC++ Redistributable（x86/x64/2015-2019/2022 多个版本）；onnx 相关报错。
7. **网络/端口**：8890 被占用、`Failed to canonicalize script path`（移动了 server 目录导致 uv 环境路径失效）。
8. **Token 消耗大**：可关闭自动术语提取来降本。

**对 DSH 的启示（直接、可执行）**
- **"重活放在本机独立进程，插件只做 UI + 调度"** 是被验证可行的架构：它天然隔离了 Python/Rust/ONNX 的依赖地狱，也让插件本体保持轻量。DSH 插件若要跑 Python 管线，强烈建议同样拆成本地 sidecar 服务 + 健康检查 + `/health` 探活。
- **"左原文右译文"必须自己造**：pdf2zh_next 原生只给 `Left&Right` **PDF 页面**，裁剪/拼接要额外做。**在阅读器里做"两个视图同步滚动"比在 PDF 里拼页面体验好得多**，也更省事。
- **失败必须显式暴露**：它的"失败回退原文"导致用户以为是漏译。我们必须在标注/段落上显示"该段翻译失败（可重试）"。
- 依赖必须锁版本：这个项目直接把 `pdf2zh_next/BabelDOC/PyMuPDF` 锁死到具体版本，说明**该管线对版本极度敏感**。

---

### 1.6 Hypothesis（PDF / 网页标注的锚定算法）

**解决什么问题**：在**别人家的页面**（网页或 PDF）上做标注，并保证链接/标注在页面重排版、换浏览器、甚至原页面轻微变化后仍能定位回去。

**定位**
- `hypothesis/client` 是浏览器端标注客户端，是 Hypothesis 浏览器扩展的核心，也可嵌入自家页面。
- 许可证 **BSD-2-Clause**（2-clause "Simplified" BSD）。
  - 来源：<https://github.com/hypothesis/client>（raw README）

**选择器模型（`src/annotator/anchoring/types.ts`，原文结构）**
| 选择器 | 内容 | 用途 |
| --- | --- | --- |
| `RangeSelector` | `startContainer`/`endContainer`（XPath）+ `startOffset`/`endOffset` | 最精确，但最脆弱（DOM 结构一变就废） |
| `TextPositionSelector` | 相对 root 的**字符偏移** `start`/`end` | 快，但受空白/文本重排影响 |
| `TextQuoteSelector` | `exact` + `prefix` + `suffix`（**上下文各 32 字符**，代码中 `contextLen = 32`） | 最鲁棒，靠"引用 + 上下文"重新搜回 |
| `MediaTimeSelector` | 音视频时间区间（`data-time-start/end`） | 媒体场景 |
| `PageSelector` / `ShapeSelector` | PDF 页索引 + 页内 rect/point（**PDF 用户空间坐标**） | PDF 页级/图形标注 |

**核心算法（`html.ts` 的 `anchor()`）**
- 收集所有选择器后，**按"从简单到复杂"的顺序逐级降级**：`Range` → `Position` → `Quote` → `MediaTime`，每一级包在 `promise.catch()` 里，前一级抛错才试下一级。
- `Position` 命中后必须**断言 quote 一致**（`maybeAssertQuote` 里 `range.toString() !== quote.exact` → 抛 `quote mismatch`），防止"位置对但文本已变"。
- `describe()` 反向：从一个 `Range` 一次性生成**全部类型**的选择器数组（`MediaTime/Range/Position/Quote`），单个失败静默跳过 → **多选择器冗余存储是设计前提**。
- 细节：`TextQuoteAnchor.fromRange` 会把 `<br>` **替换为空格**后再存 `exact`，保证跨行选择的 prefix/suffix/exact 三者一致（`renderedTextFromRange` / `brPositionsInText`）。

**PDF 特化（`src/annotator/anchoring/pdf.ts`）—— 本报告最关键的证据链**
1. **PDF 锚定强制要求 `TextQuoteSelector`**：`anchorRange()` 开头即 `if (!quote) throw new Error('No quote selector found')`，因为需要 quote 来校验 position 结果是否仍然有效。
2. **文档级字符偏移怎么来**：逐页 `pageView.pdfPage.getTextContent({normalizeWhitespace:true})`，再 `items.map(it => it.str).join('')` 拼成页文本，逐页累加得 `getPageOffset(pageIndex)`；`findPageByOffset(offset)` 反查所在页。
3. **纯文本偏移 ≠ 文本层偏移**：定位到页后还要 `translateOffsets(pageText, textLayerStr, start, end, isNotSpace, {normalize:true})` 把偏移映射到 `.textLayer` 的 `textContent` 上；两者不一致时 `warnOnce('Text layer text does not match page text. Highlights will be mis-aligned.')`。这是**PDF 标注错位的第一大来源**。
4. **页面未渲染时的降级**：若 `page.renderingState !== FINISHED` 或文本层未渲染完成，则创建一个 **placeholder 元素**占位，返回指向占位符的 Range，等页面滚动到位后再 re-anchor（`createPlaceholder`）。
5. **quote 搜索策略**：把页文本与 quote 都做**去空白**（`stripSpaces`，覆盖 `' \f\n\r\t\v\u00a0'`）后比对；带 position hint 时按"与期望页的距离"给页面排序；用 `matchQuote()` 打分，命中"exact + prefix 或 suffix 也精确"时提前 break；结果写入 `quotePositionCache`（key = `quote:pos`）加速同会话重锚定。
6. **明确不支持跨页选择**：`getTextLayerForRange()` 中 `if (startTextLayer !== endTextLayer) throw new Error('Selecting across page breaks is not supported')`。
7. **图形标注**：`ShapeSelector` 存 **PDF 用户空间坐标**（`rect/point` + `view: page.view`），渲染时用 `viewport.convertToViewportPoint()` 换算，再**归一化到 0..1 的页宽/页高比例**（`clampCoord(left / viewport.width)`）。
8. **扫描件判定**：`documentHasText()` 遍历页面取文本，全空则说明无文本层。

**对 DSH 可复用的点**
- **直接采用它的锚定数据模型与降级顺序**（quote 必选 + position 加速 + rect 兜底），这是业界最成熟、且被真实大规模使用的方案。
- **BSD-2-Clause 允许我们改造进闭源/商业插件**（保留版权与许可声明即可），是整个生态里许可证最友好的一块。
- `stripSpaces + NFKD 规范化 + prefix/suffix 上下文`这套"宽松匹配"是 PDF 场景的必需品，直接抄。

**坑**
- 强耦合 PDF.js 内部 API：`PDFViewerApplication`、`page.textLayer.textLayerDiv`、`.endOfContent` 元素、`RenderingStates` 枚举常量（源码注释里自嘲「Reproduced here because this enum is not exported consistently across different versions of PDF.js」）→ **升级 PDF.js 会破**。
- 依赖页面文本与 PDF 提取文本一致；扫描件/坏字体 PDF 直接不可用。
- 跨页选择不支持 → 协议文档里跨页条款无法一次标注，必须拆成多条（产品上要想好）。

---

### 1.7 PDF.js 的 textLayer 机制（为什么"文本层"是一切的基础）

**事实（`src/display/text_layer.js`）**
- `TextLayer` 接收 `textContentSource`（来自 `page.getTextContent()` / `streamTextContent()`）、`container`、`viewport`，为**每个文本项创建一个绝对定位的 `<span>`**。
- 定位方式：把几何变换矩阵 `geom.transform` 与页面基础变换 `this.#transform`（`[1,0,0,-1,-pageX, pageY+pageHeight]`，即把 PDF 坐标系翻成屏幕坐标系）相乘，得到 `left/top` 并写成**页面百分比**（`divStyle.left = ${(100*left)/pageWidth}%`），`fontSize` 由变换矩阵的模长推导，倾斜/缩放用 `divStyle.transform = matrix(a,b,c,d,0,0)` 表达。
- 产出两个**一一对应**的数组：`textDivs`（DOM span 数组）与 `textContentItemsStr`（对应的渲染字符串）。
- `hasEOL` 的文本项会插入 `<br>` → **`Range.toString()` 里出现的是换行而不是空格**（这正是 Hypothesis 必须把 `<br>` 当空格处理的根本原因）。
- 文本层还支持 `markedContent`：`beginMarkedContent`/`endMarkedContent` 会生成**嵌套 span 并带 `id`**（来自 PDF 结构树），可用作语义定位锚点；`Artifact` 会设 `ariaHidden`。
- 安全阀：`MAX_TEXT_DIVS_TO_RENDER = 100000`，超出后停止渲染并 `warn("Ignoring additional textDivs for performance reasons.")`；处理时每 15ms 让出事件循环（`PROCESSING_TIME`/`PROCESSING_STEPS`）避免卡死。
- `update({ viewport })` 会在缩放/旋转时**重算 `#scale` 与 `#rotation`**（但已生成的 span 通过 CSS 百分比 + transform 自适应）——这就是"为什么不能存像素坐标"的直接证据。
- 许可证 Apache-2.0（源文件头 + 站点页脚）。

**对 DSH 的可复用结论**
1. **"可选中文本"完全来自 textLayer**：PDF 画布本身只是像素，没有 textLayer 就没有选区、没有 Range、没有坐标 → 标注与"AI 解释选中文本"都建立在 textLayer 上。
2. **坐标必须归一化**（百分比/比例），不能存设备像素。
3. **`textDivs` 与 `textContentItemsStr` 的下标对应关系**是"DOM 选区 → 字符偏移"的最短映射路径：判断选区起止落在第几个 span、span 内第几个字符。
4. 大页面（100k div 上限）会**部分不渲染** → 超长协议页面上，标注可能落在未渲染区域，需要 placeholder/懒锚定机制。

---

### 1.8 "AI 解释选中文本"的交互参考

#### Readwise Reader（`Ghostreader`）
- 定位为"阅读器 + 高亮 + AI"三位一体：高亮、标注被当作**一等公民**（可高亮图片、表格、富文本），键盘驱动阅读（不用鼠标即可导航/高亮/标注）。
- **Ghostreader** 被明确描述为「your GPT copilot of reading. Ask questions. Define terms. Simplify complex language.」
- 其它与"知识库"相关的形态：**本地优先 + 跨端同步**、**离线**全文搜索（"Even if you only remember a single word"）、**API-first**、以及官方 **MCP server**（可接 Claude / ChatGPT / Cursor 等 Agent 直接读你的文档库）。
  - 来源：<https://readwise.io/read>
- 可复用：AI 入口就挂在"选区/高亮"上，动作是**语义化的四个动词**——提问、定义术语、简化语言、（隐式）翻译；对协议文档我们应换成：**释义条款、展开缩写/引用、举例、判定条件拆解**。
- 注意：Reader 是**流式重排版阅读器**（HTML 化后阅读），不是 PDF 原位标注，所以它的高亮锚定难度低于我们。

#### Sioyek（PDF 阅读器，面向教材与论文）
- 特性：Quick Open、目录跳转、**Smart Jump**（跳到被引用的图/参考文献，**即便 PDF 没有内链**）、**Overview**（右键快速预览图/引用/表）、Marks/Bookmarks、**Highlights**（多种高亮类型，可搜索）、**Portals**（把某段与被引用图的另一处链接起来，第二屏实时跟随）。
  - 来源：<https://github.com/ahrm/sioyek>（raw README）
- **README 中没有任何 AI/LLM 解释功能的描述** → 不能把它当"选中即问"的证据；它的价值在于证明**"文档内部引用关系图"是学术/标准类 PDF 的高频刚需**（协议里就是"见 3.2.1 节""按附录 B"），我们的知识库与 AI 解释都应利用这层结构。
- 可复用：**Portals 模式**（原文条款 ↔ 其引用的定义条款）几乎就是"协议交叉引用"的最佳交互；**Smart Jump** 的思路（无内链也能跳）说明可以用启发式/LLM 补全引用关系。

#### VS Code Copilot "Explain"
- 抓取失败：`code.visualstudio.com` 的 Copilot 文档页返回内容被文档目录导航占满并截断，**无法确认 "Explain" 动作的确切行为**，本报告不引用。
- 可迁移的通用范式（行业共识，非本条来源）：选中 → 右键/快捷键 → 结果进入**旁侧面板**（而非遮挡原文的弹窗），且**保留选中上下文引用**（可点回原文位置）。这一点与 zotero-pdf-translate 的"弹窗 + 侧栏双落点"互为印证。

---

### 1.9 大模型长文档阅读 / 知识库的常见做法：RAG vs 结构化索引

**Anthropic《Contextual Retrieval》要点（原文）**
- 传统 RAG 流程：切块（通常几百 token）→ embedding → 向量库 → 按语义相似度取 top-K 塞进 prompt。
- 传统 RAG 的**核心缺陷是"破坏上下文"**：举例「The company's revenue grew by 3% over the previous quarter.」这个块本身看不出是哪家公司、哪个季度。
- 解法：给每个 chunk **前置 50–100 token 的"情境说明"**（由模型基于全文生成），再分别做 **Contextual Embeddings** 与 **Contextual BM25** 索引。
- **数字（原文）**：Contextual Embeddings 使 top-20 检索失败率降 **35%**（5.7%→3.7%）；叠加 Contextual BM25 降 **49%**（5.7%→2.9%）；再加 **rerank** 降 **67%**（5.7%→1.9%）。
- **成本**：借助 prompt caching，一次性生成情境化 chunk 的成本为 **$1.02 / 百万文档 token**（按 800 token chunk、8k token 文档、50 token 指令、100 token 情境估算）。
- **何时不该用 RAG（原文）**：知识库 **< 200,000 token（约 500 页）** 时，直接把整个知识库塞进 prompt 更简单，配合 prompt caching 可以「延迟降低 >2×、成本降低多达 90%」。
- **为什么 BM25 不能省**：embedding 擅长语义但会漏**精确匹配**；例子「Error code TS-999」——向量检索只会找到"泛泛的错误码内容"，BM25 才能命中精确串。对技术术语、唯一标识符尤其有效。
- 其它实现注意事项：chunk 大小/边界/重叠影响效果；不同 embedding 模型收益不同（Gemini、Voyage 表现好）；**top-20 chunks 优于 top-5 / top-10**；rerank 很有效但要权衡延迟。
  - 来源：<https://www.anthropic.com/news/contextual-retrieval>（实际重定向到 <https://www.anthropic.com/research/contextual-retrieval>）

**映射到"上千页协议文档"的结论**
- 1000+ 页 ≈ 远超 200k token 的"整篇塞入"阈值 → **必须做检索**，但也说明"分档"是自然的：单份协议若 < 500 页可整篇注入；多份协议/上千页必须走向量 + BM25 混合。
- **协议文档的特殊性强化了 BM25 的地位**：条款号（`4.2.3.1`）、缩写（`MAC`、`PDU`、`IE`）、报文名、版本号、状态码，全是"精确串匹配"场景 —— 纯向量检索会漏。**混合检索（BM25 + 向量 + rerank）不是可选项，是必需项。**
- "情境化 chunk"对协议尤其关键：一个条款常常只是「The UE shall apply the procedure described in clause 5.3.2.」——**脱离章节标题就完全不可检索**。我们必须在每个 chunk 上强制附带 `文档名 + 章节号 + 章节标题 + 父级章节` 作为结构化前缀（正好对应本报告建议的"章节索引"）。
- **"页面锚点 + 章节索引 + 关键词检索"与 RAG 并非二选一**：前者是**索引骨架**（保证可跳转、可引用、可标注），后者是**召回手段**。协议阅读器的正确形态是：
  - 骨架：目录树（章节号 → 页区间 → 文本块 id）；
  - 召回：BM25（条款号/术语精确命中）+ 向量（语义近似）+ 可选 rerank；
  - 落点：所有召回结果都带 **(pageIndex, blockId, quote)**，能一键跳回 PDF 原位并高亮 —— 这一步是 RAG 方案通常会丢掉的，而它恰恰是阅读器的价值所在。

---

## 2. 方案对比表：三种"实时翻译实现方式"

> 成本口径按 1000 页英文协议估算（约 40–60 万英文词，约 60–90 万 token 输入）。下表的"高/中/低"为相对量级，非精确报价。

| 维度 | (a) 全文预翻译后双栏对照 | (b) 选中/悬停即时翻译覆盖层 | (c) PDF 结构化重排后回写双语 PDF |
| --- | --- | --- | --- |
| **代表实现** | pdf2zh 的 `*-dual.pdf`；BabelDOC 的 `--use-alternating-pages-dual`；zotero-pdf2zh 的 `compare PDF`（左原文右译文）；沉浸式翻译的"整页双语" | zotero-pdf-translate 的选中弹窗/侧栏；沉浸式翻译的"划词/悬停" | BabelDOC、PDFMathTranslate/pdf2zh（mono 输出）；zotero-pdf2zh 的"翻译 PDF" |
| **技术路线** | 先得到**整篇文本流**（解析或 textLayer 提取）→ 一次性批量翻译 → 译文渲染到**与原文并列的第二视图**（或第二份 PDF） | 选区 → 取该段文本 → 单次/小批量请求 → 在选区附近渲染浮层或侧栏 | `pdfminer/PyMuPDF` 解析 → 版面检测（DocLayout-YOLO）→ 文本块/段落 → 翻译 → **在原坐标处擦除原文并回写译文**（含字体子集化、字号自适应缩放）→ 重新生成 PDF |
| **成本** | **中高、且前置集中**：约 60–90 万 token 翻译 + 少量重试；1000 页一次性跑完通常是"分钟级~小时级"（取决于 QPS）。可用**缓存**把重读成本降到接近 0 | **低、按需**：每次几百 token，读多少付多少；但**无缓存时反复读同一段会重复付费** | **最高**：翻译成本同上，**外加**版面检测模型推理、OCR（扫描件）、字体加载/子集化、PDF 重写；CPU/内存开销显著，且有**首次下载模型与字体**的固定成本 |
| **版式保真度** | **100%（原文视图完全不动）**：我们渲染的是原始 PDF，像素级不变 | **100%（原文不动）**：只是叠了一层浮层/侧栏 | **高但非 100%**：BabelDOC 自认 roadmap 未完成（line/table/跨页跨栏/outline），Known Issues 含"作者与参考文献区合段""不支持线条""不支持首字下沉""大页面被跳过"；pdf2zh 自述"initial implementation targets white-background scans"；质量目标（layout error<1%、content loss<1%）仍是**目标**而非现状 |
| **实现复杂度** | **低**：PDF 双向渲染 + 滚动同步 + 段落↔页面映射 + 缓存。核心难点只有"段落对齐/滚动同步" | **中**：textLayer 命中检测（`elementsFromPoint` / Range）+ 选区→字符偏移 + 浮层定位（避免遮挡选区、边界翻转）+ 去抖/取消；**不需要解析版面** | **最高**：版面检测模型 + 段落重组（折行/软连字符）+ 字体（多语 Noto、子集化）+ 坐标回写 + PDF 生成；依赖 Python/Rust/ONNX 多栈，且**版本极度敏感**（zotero-pdf2zh 直接把 `pdf2zh_next/BabelDOC/PyMuPDF` 锁到具体版本） |
| **失败模式** | ① 翻译服务中断 → 整段/整页空缺；② 段落切分错 → 译文与原文错位（左右不对应）；③ 上千页一次性跑完前**无可读内容**（无渐进）；④ 长文档分批时上下文断裂、术语前后不一致；⑤ 双视图滚动同步漂移 | ① **扫描件/无文本层 PDF 完全不可用**；② 悬停误触发、频繁请求被限流；③ 浮层遮挡原文/超出视口；④ 离线不可用；⑤ 无全文译文的"通读感"，读到哪翻到哪，术语一致性差；⑥ 选中跨页时取文本失败 | ① 扫描件必须先外部 OCR，否则 `Scanned PDF detected` 直接失败；② **翻译失败回退原文**，用户误以为漏译（zotero-pdf2zh FAQ 明确）；③ 重影/断行（OCR 不准）；④ 跨页/跨栏段落错乱（BabelDOC roadmap 未完成）；⑤ CJK 字体缺字/方框；⑥ 输出文件膨胀（`--skip-subset-fonts`/`--skip-clean`）；⑦ **依赖地狱**（DLL、VC++ Redist、onnx、PyMuPDF 版本冲突、模型下载失败）；⑧ 原 PDF 的交互特性丢失（表单、注释、链接） |
| **许可证风险** | 低（自己实现，只需选可商用的解析/渲染库） | 低（同上；锚定算法可用 BSD-2 的 Hypothesis） | **高**：BabelDOC / PDFMathTranslate / PyMuPDF / DocLayout-YOLO 均为 **AGPL-3.0** |
| **适合本项目的结论** | ✅ **主方案**：阅读主视图，版式零风险 | ✅ **必备补充**：悬停预览 + 选中翻译（低干扰、按需付费） | ❌ **不建议自研**；作为**可选外部能力**（用户本地已有 pdf2zh 时，插件调用其产物作为"双语 PDF 附件"） |

**组合建议（推荐落地形态）**

```
PDF 原文视图（PDF.js，版式 100% 保真）
├─ 左：原文        ├─ 右：译文（按段落/页对齐，虚拟滚动）
│                  └─ 悬停任意段落 → 浮层显示该段译文（即时）
│ 选中文本 → 侧栏：译文 + AI 解释 + 术语卡 + 添加高亮/评论
└─ 可选：若用户本机已装 pdf2zh/BabelDOC → 一键生成双语 PDF 附件（插件只调度，不链接代码）
```

即：**(a) 作为主阅读形态**，**(b) 作为交互补充**，**(c) 降级为外部可选依赖**。这样既拿到 100% 版式保真，又避开 AGPL 与依赖地狱，同时覆盖"通读"和"精读"两种模式。

---

## 3. 标注锚定方案建议（PDF 高亮为什么必须依赖文本层坐标或 quote selector）

### 3.1 为什么不能只存"像素坐标"

1. **PDF 页面在浏览器里只是一张画布（canvas）**，没有任何 DOM 文本节点。用户能选中文字，唯一原因是 PDF.js 在其上叠加了一个由 `TextLayer` 生成的**透明文本层**——它为每个文本项创建绝对定位的 `<span>`，位置由变换矩阵算成**页面百分比**（`src/display/text_layer.js`）。也就是说：**坐标不是"存下来"的，而是"算出来"的**，随 viewport 变化。
2. **缩放/旋转会重算**：`TextLayer.update({ viewport })` 显式重算 `#scale` 与 `#rotation`。任何"设备像素"或"某次渲染的绝对坐标"在用户缩放后立即失效。
3. **不同渲染器/版本提取的文本不同**：Hypothesis 在 PDF 锚定源码里直接写明了原因——不同 PDF 阅读器（包括不同版本的 PDF.js）在**字符与词之间的空白**上经常不一致，PDF.js 长期存在"多出空格/漏掉空格"的问题。因此它比对时**先把所有空白 strip 掉**再匹配。
4. **纯字符偏移也不够**：`TextPositionSelector` 依赖"页文本拼起来"的全局偏移，一旦文本提取结果变化（版本升级、字体替换、OCR 层差异），偏移就整体漂移；Hypothesis 因此**强制要求带 quote 来校验**（`if (!quote) throw 'No quote selector found'`），position 只当作**加速提示**。

**结论：在 PDF 上做高亮，只有两类可靠依据——① 文本层的"字符区间/文本项区间"，② quote selector（exact + 前后上下文）的反向搜索；几何矩形只能作为最后的兜底与渲染用途。** 这与 Hypothesis 的四选择器 × 降级链设计完全一致，也与 Zotero/pdf2zh 生态"翻译寄生在标注对象上"的做法相容。

### 3.2 最小可行实现（MVP，可直接落地）

**① 数据模型（一条标注）**

```jsonc
{
  "id": "uuid",
  "docId": "sha256-of-file",          // 文件指纹，换文件即失效
  "pageIndex": 42,                     // 0-based
  "selectors": {
    "quote":    { "exact": "...", "prefix": "≤32 chars", "suffix": "≤32 chars" },
    "position": { "start": 183402, "end": 183460 },   // 文档级 join 偏移
    "rects":    [[0.12, 0.34, 0.88, 0.37]]            // 页宽高归一化 0..1
  },
  "color": "yellow",
  "comment": "…",
  "translation": "…",                  // 译文寄生在标注上（借 zotero-pdf-translate 思路）
  "createdAt": "…", "updatedAt": "…"
}
```

**② 建索引（打开文档后一次性）**
- 逐页 `getTextContent()` → `items.map(i => i.str).join('')` → 累加得到 `pageOffsets[]`（页起始全局偏移），与 Hypothesis 的 `getPageOffset` 完全一致。
- 同时缓存每页的 `textLayerStr`（`.textLayer` 的 `textContent`），因为 DOM 偏移与提取偏移**不一定相等**，需要 `translateOffsets` 式映射。

**③ 选区 → 选择器（写入路径）**
- 从 `window.getSelection()` 取 Range，确认起止在同一页的 `.textLayer` 内（**跨页选择直接拒绝或拆成两条**——Hypothesis 明确不支持跨页）。
- 找到起止 span 在 `textDivs` 中的下标 + span 内字符偏移 → 换算成页内偏移 → 加上 `pageOffsets[pageIndex]` 得全局 `position`。
- `quote.exact` = 选区文本（**先把 `<br>` 当空格**，因为 `TextLayer` 在 `hasEOL` 时插入 `<br>`，否则 `Range.toString()` 会带换行，与后续匹配不一致）；`prefix/suffix` 各取 32 字符。
- `rects` = `range.getClientRects()` 相对 `.page` 容器归一化到 0..1（注意除以页宽高，不要存像素）。

**④ 重新锚定（读取路径，按以下顺序降级，任一步成功即停）**
1. **position 快速路径**：`findPageByOffset(position.start)` → 取该页文本切片 → **strip 空白 + NFKD 后**与 `quote.exact` 比对，一致则接受（不一致 → 进入 2）。
2. **quote 搜索**：在页文本（必要时扩展到相邻页/全文）中去空白后搜 `exact`；用 `prefix/suffix` 计分，用 `position` 做 hint（按"距期望页的距离"排序页面）。命中后把去空白偏移映射回原文本偏移。
3. **rect 兜底**：在 `position` 附近页范围内，找与 `rects` 的 IoU 最高的文本片段（`text-in-rect` 式做法），**必须再用 quote 校验**，校验不过则判定为 orphaned。
4. **未渲染页**：`page.renderingState !== FINISHED` 时创建 placeholder 占位，页面进入视口后再 re-anchor（Hypothesis `createPlaceholder` 的做法）。
5. **状态标记**：`ok / shifted（quote 匹配但位置移动） / orphaned（找不到）`，UI 上把 `orphaned` 的标注收进"失效标注"列表，绝静默丢弃。

**⑤ 渲染**
- 在 `.page` 容器内绝对定位 `<div>`，用归一化 `rects` × `page.clientWidth/Height` 即得像素位置（**每次布局都重算**，永不缓存像素）。
- 只渲染视口内 ±1 页的标注；跨页标注渲染成两段矩形。
- 100k div 上限、超大页面（`MAX_TEXT_DIVS_TO_RENDER`）：对超长页面必须在"文本层未完整渲染"时也能显示标注 → 标注层与文本层解耦，用 `textContent`（非 DOM）做锚定输入。

**⑥ DOCX 怎么办**
- DOCX 没有坐标空间（是流式文档）→ **不需要 rects**，锚定退化为 `块索引 + 块内字符偏移 + quote`，即 Hypothesis 的 HTML 方案（`RangeSelector` 用块路径替代 XPath）。这与 PDF 方案共用同一套 `quote/position` 字段，只是 `rects` 为空。

### 3.3 必须提前想清楚的 5 个坑（均有外部证据）

| 坑 | 证据 | 应对 |
| --- | --- | --- |
| 文本层与提取文本的空白不一致 → 高亮错位 | Hypothesis `pdf.ts`：`warnOnce('Text layer text does not match page text. Highlights will be mis-aligned.')` | 比对前 `stripSpaces` + NFKD 规范化；偏移用 `translateOffsets` 映射 |
| 跨页选择 | Hypothesis：`throw new Error('Selecting across page breaks is not supported')` | 产品层禁用或自动拆条；UI 提示"已拆成两条标注" |
| 扫描件无文本层 → 完全无法标注 | Hypothesis `documentHasText()`；zotero-pdf2zh FAQ "Scanned PDF detected" | 提前检测，提示先 OCR；OCR 后文本层变化会使旧标注漂移 → 标注与"文本层版本/OCR 指纹"绑定 |
| `<br>` 导致 `Range.toString()` 含换行 | PDF.js `text_layer.js` `#appendText` 中 `if (geom.hasEOL) → createElement('br')`；Hypothesis 把 `<br>` 当空格 | 读写两侧统一"br→空格"归一化 |
| 缩放/换设备后坐标失效 | PDF.js `TextLayer.update({viewport})` 重算 scale/rotation | 只存归一化比例；渲染时实时换算 |

---

## 4. 对 DSH 插件的直接启示

### 4.1 可直接借用（成熟开源件）

| 能力 | 可借用件 | 许可证 | 借用方式 | 风险 |
| --- | --- | --- | --- | --- |
| PDF 渲染 + 文本层 + 文本提取 | **PDF.js** | **Apache-2.0** | 直接依赖；`textDivs`/`textContentItemsStr` 下标对应可用于选区→偏移映射 | 低。注意 `TextLayer` 内部 API 随版本变化（用公开 API 而非私有字段） |
| 标注锚定算法（quote + position + rect 降级链） | **hypothesis/client** 的 `src/annotator/anchoring/*` | **BSD-2-Clause** | 移植 `types.ts`/`html.ts`/`pdf.ts` 的算法与数据模型；保留版权声明 | 低（许可证友好）。但它耦合 PDF.js 内部 API，需改为基于公开 API 重写胶水层 |
| 译文寄生在标注对象上的数据模型 | **zotero-pdf-translate** 的交互设计 | AGPL | **只借鉴设计，不抄代码** | 中（不可复制代码） |
| 术语库 CSV 格式（source/target/lng） | **BabelDOC** 的 `--glossary-files` | AGPL | 只沿用**格式约定**（抽象想法不受版权保护） | 低（格式无版权） |
| 自适应字号回写策略（源中位字号起排、缩小塞回原框） | **pdf2zh** README | AGPL | 只借鉴策略 | 低 |
| 混合检索（BM25 + 向量 + rerank）与"情境化 chunk" | **Anthropic Contextual Retrieval**（公开方法论 + cookbook） | 方法论，非代码 | 直接采用思路；按 `章节号+章节标题+父章节` 生成 chunk 前缀 | 低 |

### 4.2 必须自研（无成熟开源件可白拿）

1. **"左右分屏 + 段落级对齐 + 滚动同步"的双语对照视图**
   - 现成方案要么是"两个 PDF 文件并排"（pdf2zh 的 Left&Right，本质是拼页面），要么是"网页 DOM 注入"（沉浸式翻译）。**"一个 PDF 原文视图 + 一个译文流视图、按段落对齐同步滚动"没有可用的开源实现**。
   - 这是本插件最大的差异化点，也最难：段落 ↔ 页码/坐标的映射表要自己建（解析 textLayer 文本块 + 版面启发式或用 LLM 判段落边界）。
2. **协议知识库的"章节骨架"**
   - 把目录（PDF Outline / 标题正则 `^\d+(\.\d+)*\s`）解析成"章节号 → 页区间 → 文本块 id"三级索引，并作为所有检索结果的落点。BabelDOC/pdf2zh 的 outline 支持都还停留在 roadmap。
3. **AI 解释的"协议语义模板"**
   - 现有参考（Ghostreader）只有通用动词（提问/定义/简化）。协议场景需要结构化输出：`条款类型（shall/should/may）`、`义务主体`、`条件分支`、`引用的其它条款`、`异常/回退行为`。这层模板只能自研。
4. **翻译失败/低置信段落的显式呈现与重试机制**
   - 现有工具的通病是"失败回退原文"（zotero-pdf2zh FAQ），用户看不出哪段没翻。必须自研 per-段落状态机。
5. **多份协议的跨文档术语一致性**
   - 沉浸式翻译有术语库但闭源；BabelDOC 有 CSV 术语表但不跨文档、不自动对齐。跨文档术语抽取 + 冲突消解 + 人工确认流程需自研。
6. **（若做）结构化重排回写 PDF**
   - 该能力虽然有 BabelDOC/pdf2zh，但全部 AGPL-3.0，且依赖地狱严重。若确实需要，**唯一低风险路径是"用户自行安装、插件仅通过本机 HTTP/CLI 调度其产物"**，并让用户明确知晓来源（类似 zotero-pdf2zh 的 sidecar 模式）；即便如此，AGPL §13（网络交互需提供源码）仍可能被主张，**建议默认不内置，只做可选外部集成**。

### 4.3 许可证红线（本次已逐一核实）

| 组件 | 许可证 | 能否进闭源/商业插件 | 备注 |
| --- | --- | --- | --- |
| PDF.js | **Apache-2.0** | ✅ 可以 | 保留 LICENSE/NOTICE |
| hypothesis/client | **BSD-2-Clause** | ✅ 可以 | 保留版权声明 |
| BabelDOC | **AGPL-3.0** | ⚠️ 高风险 | 独立进程调用亦可能触发 §13；不得静态/动态链接进插件 |
| PDFMathTranslate / pdf2zh | **AGPL-3.0** | ⚠️ 高风险 | 同上 |
| zotero-pdf2zh | **AGPLv3** | ⚠️ 高风险 | 同上 |
| zotero-pdf-translate | **AGPL**（README 声明） | ❌ 不可抄代码 | 只借鉴交互设计 |
| PyMuPDF | **AGPL-3.0** | ⚠️ 高风险 | 商业使用需另购商业许可（许可条款本次未抓取，**需向厂商核实**）；若自研回写 PDF，考虑改用 **pdf-lib / jsPDF / pdfkit** 等宽松许可库 |
| DocLayout-YOLO | **AGPL-3.0** | ⚠️ 高风险 | 版面检测若自研，需换成许可宽松的替代（如自训模型）或规避 |
| Immersive Translate | 闭源 | ❌ 无源码 | 仅参考交互；旧版 fork 上游 `Traduzir-paginas-web` 为 MPL-2.0 |

**一句话结论**：**"读 + 标注 + 翻译显示"这条链可以全部用 Apache-2.0 / BSD-2 的组件搭出来；"改 PDF"这条链目前全部落在 AGPL-3.0 里。** 因此架构上应把"改 PDF"隔离成可选的外部依赖，而不是核心路径。

### 4.4 推荐的分层架构（由调研结论直接推导）

```
┌───────────────────────────── DSH 插件（TS，闭源友好） ─────────────────────────────┐
│ L1 阅读层   PDF.js (Apache-2.0)：canvas + textLayer + 目录/大纲                     │
│ L2 锚定层   hypothesis 锚定算法 (BSD-2)：quote+position+rect 降级链 → 高亮/评论     │
│ L3 翻译层   §2 的 (a)+(b)：段落预翻译缓存 + 悬停/选中即时翻译（自研，接 LLM）       │
│ L4 知识层   BM25(FTS) + 向量 + rerank；chunk 前缀 = 文档名+章节号+标题（Anthropic）  │
│ L5 AI 层    "解释选中文本"：结构化条款模板（自研）；答案必须带 (page, quote) 回链    │
│ L6 可选外挂 本机 sidecar：pdf2zh/BabelDOC 产物导入（不链接代码，只读文件）          │
└─────────────────────────────────────────────────────────────────────────────────┘
```

- **L2 先做**（它同时也是 L3 的选区基础、L4/L5 的引用基础）：没有可靠锚定，知识库里的任何答案都无法跳回原文。
- **L3 的缓存是成本关键**：1000 页全量翻译约 60–90 万 token，必须做"段落哈希 → 译文"持久化缓存，并在文档指纹变化时失效。
- **L5 的答案必须带锚点**：这是阅读器相对通用聊天的唯一优势（也是 Readwise 用 MCP 把"你的库"喂给 Agent 的思路的镜像）。

---

## 5. 关键结论速览（8 条）

1. **沉浸式翻译是闭源的**，当前版本无源码可复用；其 PDF 保版式能力来自 BabelDOC（funstory.ai）。可借鉴的是"整页/划词/悬停/输入框"四层触发模型与"版式不变"的优先级判断。
2. **BabelDOC / PDFMathTranslate / PyMuPDF / DocLayout-YOLO / 两个 Zotero 插件全部是 AGPL-3.0**；而真正构成"读 + 标注"基础的 **PDF.js 是 Apache-2.0、Hypothesis 客户端是 BSD-2-Clause**。许可证把方案清晰地劈成两半：读/标注可闭源借用，改 PDF 不可。
3. **"结构化重排回写双语 PDF"是三条路线里最贵、最脆的一条**：BabelDOC 自认 line/table/跨页跨栏未支持、作者与参考文献区会合段、大页面被跳过；pdf2zh 的 OCR 明确只针对白底扫描件；zotero-pdf2zh 的 FAQ 里"段落缺失=失败回退原文""重影""DLL/模型下载/端口占用"占据大半篇幅。
4. **PDF 高亮必须依赖文本层坐标或 quote selector**：PDF 是画布无 DOM，可选中文本完全来自 PDF.js 的 `TextLayer`；坐标由变换矩阵实时算出且随缩放/旋转重算，故只能存归一化比例；文本提取的空白差异又使纯偏移不可靠 —— 这解释了 Hypothesis 为什么**强制 quote 必选 + position 仅作加速 + rect 兜底**。
5. **Hypothesis 的 PDF 锚定链是可以直接搬的（BSD-2）**，但必须处理它的 4 个已知边界：跨页选择不支持、页面未渲染需 placeholder 延后锚定、文本层与提取文本空白不一致会错位、强耦合 PDF.js 内部 API。
6. **"选中即问"的产品形态已被验证（Readwise Ghostreader：提问/定义/简化）**，但**没有现成的协议语义模板**——"shall/should/may 义务强度、主体、条件分支、交叉引用"这套结构化解释必须自研，这是本插件真正的护城河之一。
7. **Agent 直接调用文档能力已成趋势**：pdf2zh 提供 MCP 模式，Readwise 提供 MCP server 让 Claude/ChatGPT 读用户文档库 → DSH 插件的解析/翻译/检索应设计成**可被工具层调用**的接口，而不只是 UI。
8. **上千页协议必须走"结构化骨架 + 混合检索"，不能只靠向量 RAG**：Anthropic 明确指出知识库 >200k token（约 500 页）就要检索，且 embedding 会漏掉 `TS-999` 这类精确串、BM25 才能命中；协议文档充满条款号/缩写/状态码，因此 **BM25 + 向量 + rerank + 章节前缀**是最低配置，且所有召回结果必须带 `(pageIndex, quote)` 才能跳回原文。

---

## 附：主要来源清单

- 沉浸式翻译：<https://github.com/immersive-translate/immersive-translate>（raw README / INSTALLATION.md）、<https://api.github.com/repos/immersive-translate/old-immersive-translate>；官网 <https://immersivetranslate.com/>（403，未获取）
- BabelDOC：<https://github.com/funstory-ai/BabelDOC>、<https://github.com/funstory-ai/BabelDOC/blob/main/LICENSE>
- PDFMathTranslate：<https://github.com/PDFMathTranslate/PDFMathTranslate>、<https://github.com/PDFMathTranslate/PDFMathTranslate/blob/main/LICENSE>、论文 <https://aclanthology.org/2025.emnlp-demos.71/>
- zotero-pdf-translate：<https://github.com/windingwind/zotero-pdf-translate>
- zotero-pdf2zh：<https://github.com/guaguastandup/zotero-pdf2zh>
- Hypothesis：<https://github.com/hypothesis/client>、`src/annotator/anchoring/{types,html,pdf}.ts`
- PDF.js：<https://mozilla.github.io/pdf.js/>、<https://github.com/mozilla/pdf.js/blob/master/src/display/text_layer.js>
- Readwise Reader：<https://readwise.io/read>
- Sioyek：<https://github.com/ahrm/sioyek>
- Anthropic Contextual Retrieval：<https://www.anthropic.com/news/contextual-retrieval>
- 许可证元数据：<https://api.github.com/repos/pymupdf/PyMuPDF>、<https://api.github.com/repos/opendatalab/DocLayout-YOLO>
