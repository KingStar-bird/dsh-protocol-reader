# 实施进度（按 docs/PLAN.md 的阶段）

> 最近更新：2026-12-18（第二轮全面 review：Host + Client 只读审查发现 8+8 项问题，已全部修复并补回归测试；含 DOCX 多页重复、模糊 TM 符号比较符误复用、并排整本任务丢失、文档更新后不重建/旧图旧索引、渲染队列 >24 页丢请求、浏览器模式词索引错位、阅读位置/模型钉住因 `docId` 丢失失效、搜索/解释/批注保存竞态等。测试 631 通过 / 4 跳过 + Python 72 项，20 套）
>
> ## 当前状态（以此为准，下面的逐轮记录里的数字是当时的历史值）
>
> | 项 | 当前值 | 怎么查 |
> |---|---|---|
> | 插件版本 | 0.9.0 | `GET /protocol-reader/api/ping` |
> | 测试 | `node tests/run.mjs`，**635 项通过 / 4 项跳过**（JS，跳过的是需要真实 LLM 的 4 项，走内嵌 Host 时）+ **72 项**（Python 建库/分页/嵌入指纹），20 套 | 直接跑（无真实 Host 时自动启动内嵌 Host） |
> | 客户端模块 | `src/client/` 下 **29 个** `.js`（含 `pdfjs-entry`/`pdfjs-model`/worker）；`reader.js` 约 **1470** 行 | `ls src/client` |
> | Host 路由 | `src/host/routes.js` 里 **35 条 path**，全部实测有响应 | `docs/AUDIT.md` §2 |
> | 冷页渲染 p50 | **74 ms**（110 dpi）/ 92 ms（144 dpi）/ 130 ms（198 dpi），基线 729 ms | `docs/PLAN-V2.md` P11-1 |
> | Agent 工具 | **5 个**：`protocol_doc` / `protocol_explain` / `protocol_annotations` / `protocol_kb`（新增 `op embed`、`query hybrid:true`） / `protocol_terms` | `src/host/tools.js` |
> | 知识库产物 | `kbVersion 4`；IB：2246 节 / 7353 条款（488 条为表格内碎片，带 `table:true`）/ 327 图 / 655 表（644 有单元格矩阵）/ 260 术语 / **120 自动术语候选** | `~/.dsh/protocol-reader/kb/` |
> | 语义索引（可选） | `semantic.sqlite`：本地 ONNX `multilingual-e5-small`（384 维，量化 113MB）+ `~/.dsh/protocol-reader/models/multilingual-e5-small/`；IB 可嵌入 **6005** 条，建库实测 **~4.7 分钟**（一次），查询编码 ~1.5s；无索引/无模型/过期自动退回关键词 | `python py/embed.py status <kbDir>` |
> | 翻译记忆 | `~/.dsh/protocol-reader/tm/<lang>.jsonl`，跨文档复用 + 术语表门控 + **模糊匹配（保守守卫）**；行内含 `source` | `translate.js` |
> | 翻译任务调度 | 窗口任务（当前页 -1..+2）优先；整本任务后台分块（≤3 页/≤90 块）遇窗口请求 park、结束后 resume；`POST /api/translate/start` 可带 `mode:"full"` | `translate.js startJob` / `tests/translation-jobs.test.mjs` |
> | 阅读位置锚定 | 逻辑锚点 `{page, fraction}`（`utils.scrollAnchor` / `anchorScrollTop`）；侧栏开合、窗口/面板缩放、缩放/适宽、双语切换造成的版心宽度变化后自动重算 `scrollTop`；SCROLL_MEMORY 存逻辑锚点并在首次真实测量后恢复 | `reader.js` `anchorRef` / `tests/utils.test.mjs` |
> | 已修严重缺陷 | 6 项（KB 注册表冲突、`/api/raw` 任意文件读取、翻译缓存键缺术语指纹、KB 表格提取丢失、PDF 句柄锁文件、术语匹配子串假命中），均有回归测试 | 见「P0 优化」「P1 优化」 |
> | 竞品对比 | `docs/COMPARISON.md`（30+ 项目、三条赛道、P0+P1 十项 + P2-11/12 已落地） | — |
> | 未完成项 | 见 `docs/PLAN-V2.md` 顶部状态表；P2-13 双语 PDF 导出、P2-14 OCR/TTS/EPUB/云同步均按用户决定不做；竞品清单已结项 | — |
>
> 2026-12-11 做过一次只读回归审计（40 项发现），报告在 `docs/AUDIT.md`。
> 2026-12-14 完成了竞品对比后的 **P0 五项**；2026-12-15 完成了 **P1 五项**；2026-12-17 完成了 **P2-11 语义召回 + P2-12 模糊 TM**（详见文末）。

## 总览

| 阶段 | 状态 | 备注 |
|---|---|---|
| P0 骨架 | ✅ 已完成（已实测） | 自定义 tab 类型接管 PDF、Host HTTP 路由、token 注入、插件图标/详情页 |
| P1 能读 | ✅ 已完成（已目视验收） | 页图 + 词层 + 目录 + 搜索 + 缩放/翻页/键盘 |
| P2 能翻 | ✅ 已完成（已目视验收） | 双语对照（译文与原文版式一致）、选中即译、落盘缓存 |
| P3 能标 | ✅ 已完成（已目视验收） | 高亮 + 评论 + `quote/position/rect` 三选择器锚定链 |
| P4 能解释 | ✅ 已完成（已目视验收） | 结构化解释 + SSE 流式逐字输出 |
| P5 Agent 工具 | ✅ 已完成（已实测） | `protocol_doc` / `protocol_explain` / `protocol_annotations` |
| P6 打磨 | ✅ 已完成 | DOCX（自带排版引擎）、整本预翻译、术语表种子 |
| P7 通用知识库 | ✅ 已完成（已目视验收） | 自动探测文档约定、知识库产物、注册表与映射、`protocol_kb` 工具、FTS5 |
| P8 浏览器渲染 | ✅ 已完成（已目视验收） | pdf.js 备选渲染：无 Python 也能读 PDF，同一套选中/高亮/双语 |
| P9 术语库 | ✅ 已完成（已目视验收） | 每文档中英术语表、AI 生成候选、确认后强制统一译名、导出/导入 |

## 关键踩坑记录（对后续阶段有用）

1. **`props.hooks.tabInfo` 不存在**：安装态 tab body 收到的是**顶层 prop `useTabInfo`**（另外还有 `sessionId`、`renderFactorySlot` 等标准 props）。地址取 `useTabInfo().tab.navigation.address`。
2. **`<img src>` 到 `dsh-app://` 协议不会发请求**：页图必须用 `fetch()` 拿 PNG 再转 `Blob URL` 渲染。JSON 接口同理走同源相对路径。
3. **滚动容器自身宽度不可测**：会在滚动条出现/消失之间振荡导致页面冻死。测**非滚动父容器**宽度 + `scrollbar-gutter: stable` + 2px 抖动过滤。
4. **中文源码被 PowerShell 破坏过**：client.js 内所有中文改为 `\uXXXX` 转义；以后改这个文件只用 `write`/`edit` 工具，不用 PowerShell 读写。
5. **主题 token 名必须照 `client/Theme/listTokens` 取，不能猜**。真实 token 只有这些：
   `--dsw-alias-bg-base` / `-bg-layer-1` / `-bg-layer-2` / `-bg-overlay`、`--dsw-alias-border-l1` / `-l2`、
   `--dsw-alias-label-primary` / `-secondary`、`--dsw-alias-brand-primary`、
   `--dsw-alias-state-error-primary` / `-success-` / `-warn-` / `-idle-`、`--dsw-specific-sidebar-fill`。
   猜错的 token（如 `--dsw-alias-text-primary`、`--dsw-alias-bg-primary`）会**静默**走 fallback：
   暗色主题下白底 + 浅字 = 看起来像空白浮层。弹层 fallback 用 `Canvas`/`CanvasText` 这类系统色，别硬编码 `#fff`。

## P2 已实测数据（Host 侧，`/api/translate/*`）

| 用例 | 结果 |
|---|---|
| 选区即时翻译（C9-26 条款，1 段） | 200，**1.2 s**，译文保留 `C9-26`、把 shall not 译为「不得」 |
| 真实 1981 页 PDF，p.301–302 共 40 块 | 作业 **~6 s** 完成，0 失败；再次读取全部命中缓存 |
| 12 页 fixture，p.1–2 共 16 块 | **2.4 s** 完成，0 失败 |
| 缓存键 | `sha1(lang + model + 规范化文本)`，落盘 `<cache>/translate/zh.jsonl` |
| 默认模型 | 会话默认模型（`bitintelgence/deepseek-v4.1-flash`） |

翻译提示词约束：条款号/字段名/操作码/十六进制保留原文；`shall=应 / shall not=不得 / should=宜 / may=可`；输出严格 JSON 数组；失败块单独重试一次，仍失败则**显式标记失败**（不静默回退原文）。

## P2 待人工验收

1. 打开 `samples/test-protocol.pdf`，点工具栏 **「双语」** → 左原文、右译文两栏，右侧逐段中文，顶部显示进度 `X/Y`；
2. 右侧点任意译文段 → 左侧跳到对应页并**闪一下该段的位置框**；
3. 在左侧选中一段英文 → 浮条出现 → 点「翻译」→ 浮层显示译文（约 1–2 秒）。


## P0 验收记录

- `@local/dsh-protocol-reader` 已通过 `plugin_manager install_bundle` 安装到 `desktop` profile，`application: applied`。
- `cordis_inspect_query(client, Slots, listSubTree, {root:'sidebar.right.pane.tab'})` 的 occupants 列表包含
  `@local/dsh-protocol-reader`（`active: true`）→ **客户端 tab body 注册成功**。
- `GET /protocol-reader/api/ping` → `{"ok":true,"version":"0.2.0"}` → **Host 路由可用**（loopback 同源）。
- `GET /protocol-reader/api/doc?address=...` 对 absolute 地址解析出真实路径并 stat 成功。（当时叫 `/api/describe`，后来随路由整理改名为 `/api/doc`；`/api/describe` 已不存在。）

## P1 已完成与实测数据

### 文档模型（`py/docmodel.py`）

在真实 1981 页 IB Vol1 r1.4 上：

| 指标 | 数值 |
|---|---|
| 构建耗时 | **44.8 s**（1981 页，含两次探测扫描 + 全量抽取 + 落盘） |
| 词数 | 647,119（原始约 80 万，页眉/页脚/行号剔除 121,201 词） |
| 段落块 | 32,640 |
| 标题（启发式） | 2,993 |
| 书签（outline） | 2,246 |
| 页眉页脚漏检 | 已修复：p0301 顶部不再混入 "InfiniBandTM Architecture…"；行号列（右侧 1–42）整列剔除 |
| 与既有 KB 对照 | `p0301` 正文首行与 `C:\xiaojinxing\RDMA\doc\kb\vol1r1.4\pages_clean\p0301.txt` 一致 |

模型产物：`<文档目录>/.protocol-reader/<sha1(path)[:10]>/`
（`doc.json`、`pages/pNNNN.json`、`pages_clean/*.txt`、`pages_raw/*.txt`、`img/`、`build-report.json`）

### Host 接口实测（1981 页文档）

| 接口 | 耗时 | 说明 |
|---|---|---|
| `GET /api/ping` | 5 ms | |
| `GET /api/doc` | 19 ms（已就绪）/ 首次触发构建 | 构建进度可轮询（page/pages） |
| `GET /api/model?pages=301,302` | 4 ms | 词+块模型 |
| `GET /api/page?p=301&dpi=144` | 28–42 ms（已缓存） | 首次约 400 ms（python 冷启动） |
| 4 页并发取图 | **34 ms 总计** | 请求合并为一次 python 进程 |
| `GET /api/search?q=C9-26` | **135 ms** | 1981 页全量扫描（24 并发读） |

页图规格：612×792 pt 页面 @144 dpi = 1224×1584 PNG，约 **235 KB/页**。
（对比：JPG q88 更大 260 KB；WebP q82 135 KB 但单页编码 378 ms，收益不抵成本，故保留 PNG。）

### 客户端阅读器（`client.js`）

- 页图 + 绝对定位词层（归一化 0..1 矩形 × 当前宽度）→ 缩放/改宽度不失效、可选中复制。
- IntersectionObserver 懒加载：只挂载视口 ±1 页（`rootMargin: 1200px`），1981 页也能秒开。
- 工具栏：翻页、页码输入（Enter/失焦提交）、缩放 35%–400%、适应宽度。
- 侧栏三视图：目录树（按书签层级折叠）、正文搜索（结果带页码/片段，点击跳页）、文档信息。
- 阅读位置记忆、PageUp/PageDown/j/k/Home/End 键盘导航。
- 解析中显示进度条（首次 1981 页约 45 秒，之后毫秒级）。

## 待人工验收（P1 目视项）

1. 右侧栏打开 `samples/test-protocol.pdf`（12 页 fixture）：
   - 页图清晰、可选中文字并复制、工具栏翻页/缩放正常；
   - 目录树出现 Chapter 1/2/9 与 9.6.1.5 等条目，点击跳页正确；
   - 搜索 `C9-26` 应命中 p.9。
2. 打开真实 1981 页 IB Vol1（`C:\xiaojinxing\RDMA\doc\IB_Specification_Vol1-Release-1.4-2020-04-07.pdf`）：
   - 首次显示构建进度条约 45 秒，之后再次打开秒开；
   - 快速滚动不卡顿、页图不闪烁。
3. session 作用域地址（工作区内的文件）解析是否正常 —— 这是唯一尚未实测的 Host 分支
   （`agents.get(sessionId)` + `workingDirectory.ensure(agent)`）。

## P3 已实测数据（Host 侧，`/api/annotations`）

| 用例 | 结果 |
|---|---|
| 在 p.301 用词区间 0–12 建高亮（41 页真实文档） | 200，写入 `annotations.jsonl`，重锚 `status: ok`，rects 合并为 1 行 |
| 列表读取 | 按页 + 词序排序，逐条重锚 |
| 评论更新 / 删除 | 均生效（append-only 事件：create/comment/delete） |
| 锚定数据 | `quote{exact,prefix,suffix}` + `position{startWord,endWord}` + `rects[]`（归一化，逐行合并） |
| 重锚降级 | position+quote 校验 → ±2 页 quote 搜索（`shifted`）→ 失败标 `orphaned`（不静默丢弃） |

## P3 待人工验收

1. 选中一段英文 → 浮条点「高亮」→ 选颜色 → 正文出现半透明高亮；左侧栏「标注」页签出现该条；
2. 点高亮块 → 自动切到「标注」并展开评论框，写评论 → 保存；
3. **缩放 150% / 300%**、关掉标签页重开、甚至刷新整页 → 高亮仍压在同一行字上；
4. 点标注列表里的 `p.N` → 跳到该页并闪框。

## P4 已实测（Host 侧，`/api/explain`）

对真实 IB Vol1 p.301 的 C9-26 条款请求（6.5 s，deepseek-v4.1-flash）：

| 字段 | 实测输出 |
|---|---|
| plain | 「C9-26 规定：响应端不得在同一队列对上前序请求尚未处理到其完成不可再重排的状态之前，就上报某个请求的完成。」 |
| clauseType | `requirement` |
| obligation | `{ subject: responder, verb: "shall not", strength: mandatory }` |
| conditions | 同一队列对上存在前序请求；前序请求尚未处理到其完成不可再重排的状态 |
| crossRefs | `C9-26 → p.291`（Host 用文档 outline + 正文搜索双向解析真实页码） |
| terms | responder=响应端 / completion=完成 / queue pair=队列对 |
| ambiguities | 未说明「完成不可再重排的状态」的判定标准；未说明违反时的错误条件 |
| next | 9.6.1.5、Table 41 |

解析失败（模型输出非法 JSON）会返回错误而不是假数据；找不到的交叉引用显示「未找到」而不是猜一个页码。

### 流式实现（SSE）

`POST /api/explain?stream=1`（或 `Accept: text/event-stream`）返回 `text/event-stream`：

- 提示词要求模型把 `plain` 放在 JSON 第一个键；
- Host 用 `partialPlain()` 从**半截 JSON** 里增量提取 `plain` 的值（处理 `\n`/`\"`/`\uXXXX` 转义），每新增一段就发一个 `delta` 事件；
- 全文收完后解析成结构化对象，发 `done` 事件（含解析好页码的 `crossRefs`）；
- 失败发 `error` 事件，不会假成功。

实测（C9-26，p.301）：第一个 `delta` 在 **1.4 s**，共 36 个 delta，**2.9 s** 收完；流式累加的 plain 与最终结构化结果完全一致。

## P4 待人工验收

1. 选中一段 `shall` 条款 → 浮条点「解释」→ 左侧栏自动切到「解释」；
2. 卡片应显示：白话释义、条款类型/强度/主体、前置条件、交叉引用（**可点击跳页**）、术语、歧义点、建议下一步；
3. 点交叉引用 → 左栏跳到对应页。

## P5 Agent 工具（已实测可用）

三个工具注册进每个 agent 的作用域（`agent/created` 时注册，随 agent 处置）：

| 工具 | 能力 | 实测 |
|---|---|---|
| `protocol_doc` | `info` / `search` / `page` / `section` / `refs`，输出**恒带 `[p.N]`** | ✅ 四个 op 全部返回正确页码 |
| `protocol_explain` | 结构化条款分析，交叉引用页码由 Host 解析 | ✅ |
| `protocol_annotations` | `list` / `add`（作者标记为 `agent`） | ✅ 读到 2 条已有高亮 |

配套：`systemPrompt.section` 注入工作流说明（本 profile 的 `tool-skill` 是 disabled，所以不靠 skill 承载说明）。

**裸 schema 的坑**：`ToolDefinition.parameters` 要求标准 JSON Schema（`required: [..]` 数组），不是 author-DSL 的 `required: true`。用错会抛
`JsonSchemaError: schema.properties.X.required is not supported on type "string"`，整个插件激活失败。

**工具作用域的坑**：插件上下文上全局 `ctx.tools.register()` 对模型步骤不可见，必须在 `agent/created` 里用 `agent.ctx` 注册。

## 待人工验收（P5）

在对话里直接问，例如：
> 用 protocol_doc 查一下 test-protocol.pdf 里 C9-26 的要求，并告诉我在第几页

预期：模型调用工具、答案里带 `[p.N]`，且 N 与阅读器里跳转的页一致。

## P6 记录

### DOCX：改为自带排版引擎（原计划走 officeKit）

**原计划**：DOCX 交给 DSH 内置的 LibreOffice（`ctx.officeKit`）转成 PDF，再复用 PDF 管线。

**实测结果**：这条路径在本机不可用。officeKit 报 `LibreOffice conversion failed. | cause: EPIPE: broken pipe`；
单独运行它自带的转换器 `dsoffice.exe` 直接崩溃：`exit -1073741819`（= `0xC0000005` ACCESS_VIOLATION）。
即 DSH 捆绑的 LibreOffice 在这个环境里本身就是坏的（这也会影响内置的 Office 预览，属宿主侧问题）。

**改用方案**：`py/docxmodel.py` 自己做排版与渲染，**不依赖 LibreOffice**：

1. 用 `python-docx` 按文档顺序读出段落、表格行，识别标题级别（`Heading N` / `标题 N` / `Title`，以及 `N.N` 编号启发式）；
2. 用 Pillow + 微软雅黑（`msyh.ttc` / `msyhbd.ttc`，同一字体覆盖中英文）**实测每词宽度**，按 A4（595×842 pt）做贪心换行与分页；
3. 产出与 `docmodel.py` **完全相同**的缓存结构（`doc.json` / `pages/*.json` / `pages_clean/*.txt` / `img/`），
   因此阅读、翻译、标注锚定、Agent 工具对两种格式完全一致；
4. 页图由**同一份词框**绘制，所以文本层与图像天然对齐（高亮不会漂）。

实测（`samples/test-protocol.docx`，1 页 167 词 10 块）：构建 186 ms，页图 90 KB/375 ms，
搜索 `C9-26` 命中 p.1，翻译正常。渲染质量见 `samples/.cache/test-docx/img/p0001-144.png`。

### 其他

- **整本预翻译**：双语工具栏新增「全书翻译」，调用 `/api/translate/start` 的 `from=1,to=pages`，结果落盘缓存，重开不再付费。
- **术语表**：`samples/terms-ib-zh.tsv`（148 条，从 RDMA 知识库的 `terms-zh.tsv` 规范化成 `en<TAB>zh`），
  通过插件配置 `glossaryPath` 启用；未配置时不注入任何术语，避免把 IB 术语套到别的协议上。

### 推迟项：pdf.js 第二实现（PageSource-B）

原计划把前端 pdf.js 作为「不依赖 Python」的备选渲染。**当前推迟**，理由：
Host 侧渲染（PyMuPDF / 自带 DOCX 引擎）已经覆盖两种格式且质量可用，而 pdf.js 需要把 ~6 MB 的库与 worker
打进插件 bundle，并重新实现一套与 Host 词框模型等价的文本层——收益（仅"无 Python 环境"场景）低于成本。
接口仍是按 `PageSource` 思路隔离的（客户端只消费 `pages/*.json` 的词框 + 页图），将来要接只需替换取图与取词层。

### 测试时的编码坑（PowerShell）

用 PowerShell 请求带中文的 JSON 接口时，`Invoke-RestMethod -Body <字符串>` 会按 ISO-8859-1 编码，
把中文地址/文本弄乱（表现为 `status: unsupported-format` 之类的假故障）。正确写法是先转字节：

```powershell
$bytes = [System.Text.Encoding]::UTF8.GetBytes(($obj | ConvertTo-Json -Compress))
Invoke-RestMethod -Method Post -Uri $uri -ContentType 'application/json; charset=utf-8' -Body $bytes
```

## P7 通用知识库（核心：不绑定任何特定标准）

### 为什么重做

原来的 `protocol_doc` 只能在「页/词/块」模型上搜索——能回答「C9-26 在第几页」，但产不出**知识库**：
没有章节正文、条款清单、图表清单、术语表、构建质检报告。而用户的目标是「换一份 IEEE 标准原文，
插件照样能辅助建库并支撑精读」，所以必须把 RDMA 那套知识库**泛化**，而不是复制一份 IB 专用脚本。

### 做法：先探测「文档约定画像」（profile），再由画像驱动产物

`py/kb_build.py` 不含任何标准名或硬编码常量。它统计文档自身使用的约定，够密才采纳：

| 维度 | 候选族 | IB 实测结果 |
|---|---|---|
| 条款号 | `C9-26` 型 / `5.3.1.2` 型 / `TS 38.211` 型 / `§5.3` 型 / `Rule 9` 型 | `dotted-section`、`dash-rule`、`spec-section`（三族同时命中） |
| 图表标注 | `Figure 4-1` / `Figure 3` / `图 2`、`Table 5` / `TABLE II` / `表 1` | `figure-dash`、`table-dash` |
| 义务词 | shall / should / may / must / required、应当 / 不得 / 宜 / 可以 / 必须 | shall, may, must, should, shall not, required |
| 术语章 | 标题整串匹配 Glossary / Terms and Definitions / 术语 等 | `CHAPTER 2: GLOSSARY`（p.84） |

**整串匹配**而不是子串匹配，是为了避免把目录页的 `Chapter 2: Glossary .... 84` 误当成术语章标题
（第一版就踩了这个坑，术语表里出现了目录行）。

### 产物（与 RDMA 知识库同构，可 grep / 可 diff）

```
<kbRoot>/<slug>-<kbId>/
  kb.json        清单：kbId、源文件路径+sha256、页数、profile、统计、索引状态
  profile.json   仅画像（可手工覆盖，--profile）
  REPORT.md      构建质检：识别到什么、生成多少、何时告警
  sections.jsonl 每个章节：id / 标题 / 层级 / 起止页
  chapters/*.txt 每个一级章节一个文件，逐页插入 [[p.NNNN]] 锚
  toc.tsv        level / id / title / page / chapter 文件 / 行偏移
  clauses.jsonl  义务陈述：页 / 章节 / 命中条款号 / 义务词 / 原文
  figures.tsv    图号 / 标题 / 页码
  tables.tsv     表号 / 标题 / 页码
  glossary.tsv   术语 / 定义 / 页码
  full-clean.txt 全书正文（带页锚）
  index.sqlite   FTS5 索引（pages_fts / clauses_fts / sections）
```

### 与 RDMA 参考产物的实测对比（同一份 IB Vol1 r1.4，1981 页）

| 产物 | 本插件（全自动） | RDMA 参考（人工调参脚本） |
|---|---|---|
| 章节（sections） | 2246 | 2209（toc 行） |
| 图 | 319 | 349 |
| 表 | 646 | 664 |
| 术语 | **260** | 260 |
| 条款段落 | 7353 | —（原脚本只抽取 `C\d-\d` 规则） |
| 建库耗时 | **37 s** | — |

术语表对齐到 260 条，靠的是让页模型保留**样式 runs**（同一段内粗体词条 + 常规定义的切分），
这是 `docmodel.py` 这一轮新增的字段（`block.runs`），只有多样式段落才写，体积影响很小。

### 管理：注册表 + 文档映射

- 所有知识库集中在 `<kbRoot>`（默认 `~/.dsh/protocol-reader/kb/`，可用 `kbRoot` 配置改）；
- `registry.json` 记录 `kbId ↔ 源文件路径 / sha256 / 页数 / 画像 / 统计 / 目录`；
- 因此可以：列出全部知识库、按文档查「我已经建过库吗」、文档变了标 `fresh=false` 提示重建、删除时连带删目录。

### 三个新入口

| 入口 | 用途 |
|---|---|
| `protocol_kb` 工具（Agent） | `build` / `list` / `info` / `query` / `remove` / `link`，模型可自己为新文档建库再查 |
| `/api/kb/*`（客户端） | `list` / `status` / `build` / `remove` / `query` / `info` |
| 阅读器「知识库」侧栏 | 显示当前文档建库状态与识别到的画像、一键建库/重建、全部知识库列表（可打开源文档、可删除） |

### P7 实测

- fixture PDF：11 章节 / 11 条款段 / 3 图 / FTS5 命中；
- fixture DOCX：4 章节 / 4 条款段 / FTS5 命中 `shall not` → 2 条（说明 DOCX 与 PDF 走同一条 KB 管线）；
- 真实 IB Vol1：2246 章节 / 7353 条款段 / 319 图 / 646 表 / 260 术语，37 s；
- 映射：`/api/kb/status` 对两个文档都返回 `fresh=true`，重新打开不重复建库；
- `registry.json` 两条记录，`kbId` 与 `kb.json` 一致（曾因两侧哈希公式不同导致 id 不一致，已统一为 `sha1(sha256:pages)`）。

## P8 浏览器渲染（pdf.js 备选实现）

### 为什么做

在此之前，页面渲染完全依赖本机 Python + PyMuPDF：换一台没装 Python 的机器，插件只剩「格式不支持」。
补上 pdf.js 之后，PDF 在任何机器上都能读，而且**两条渲染路径共用同一套上层逻辑**。

### 结构：一个 `PageSource` 契约，两种实现

```
PageSource {
  pages, pageSizes, outline, stats, bodyFontSize, hasTextLayer
  pageModel(page) -> { words, blocks }      // 归一化坐标 0..1，与 Host 模型同构
  pageImage(page, dpi) -> { url, bytes }
  search(query, limit) -> { hits, total }
}
```

- `openHostSource`：走 `/api/doc|model|page|search`，Python 产出页模型；
- `openBrowserSource`：走 `/api/raw` 拿原始字节，pdf.js 在浏览器里解析并渲染。

上层（选中、高亮、双语栏、搜索、解释）只认 `PageSource`，不知道背后是哪一个。
渲染器可在工具栏切换：`自动·Host` / `Host` / `pdf.js`，自动模式下 Host 模型不可用时自动降级。

### 浏览器侧模型：为什么不能照搬

第一版按「文字框中心」分行，在真实的 IB Vol1 上**整页塌成 1 个块**——因为密集排版下行框互相重叠
（上一行下降部伸进下一行），中心聚类会把不相干的行粘在一起。最终按三条实测结论重写：

| 问题 | 做法 |
|---|---|
| 行框重叠 | 按**基线**分行，容差 = 字高 × 0.35（上下标跟随本行，下一行绝不粘） |
| 行距各不相同 | 段落断点用**该文档自己的中位行距 × 1.35**，不写死像素 |
| 页眉页脚混入正文 | 跨页采样统计签名（数字归一为 `#`）＋「页边带内且够宽」两条规则；右侧行号按 Host 同款 x 阈值剔除 |
| 首字母被单独成 item（`R ESERVED`、`BTH C HECKS`） | 紧邻且无间隙、或「单个大写字母 + 大写开头」时合并；排序按基线分桶，避免小体大写基线微差导致配错 |
| 正文字号 | 整份文档采样后按**字数加权取众数**，而不是单页中位数（单页只有 2 个块时中位数会取错） |
| 只有粗体、不加大的编号标题 | 除字号外再加「以 `9.6.1.1` / `Chapter 9` 开头且较短」的结构信号 |

### 实测对齐（同样的页，浏览器模型 vs Host 模型）

| 页 | Host 模型 | pdf.js 模型 |
|---|---|---|
| fixture p.9 | 99 词 / 5 块 / 1 标题 | 99 词 / 5 块 / 1 标题 |
| IB p.291 | 13 块 | 12 块，2 个标题（`9.4.6`、`9.5`） |
| IB p.295 | 18 块 | 18 块，4 个标题 |
| IB p.1000（表格页） | 行状块 | 20 块，首块为 `Table 227 Initialization (Continued)` |

几何全部归一化在 0..1，且两侧字段同构，所以**标注锚点可跨渲染器复用**。

### 无 Python 路径的实测

临时把 `pythonPath` 指到不存在的解释器（模拟没装 Python 的机器）：

| 端点 | 结果 |
|---|---|
| `/api/probe` | `python:false, detail:"spawn ... ENOENT"` |
| `/api/doc` | `status:"failed"` + 明确原因（不挂起） |
| `/api/raw` | 200，25,476 字节 —— 原始字节照样可取 |
| `/api/kb/build` | 干净失败并说明「知识库依赖页模型」 |
| `/api/chunk` | 200，1,763,241 字节，`new Script()` 语法校验通过 |

### 构建产物

```
build.mjs            esbuild 打包 → client.pdfjs.js（1.68 MB，内含 pdf.js + worker）
src/client/pdfjs-entry.js       浏览侧实现（open/render/model/search）
src/client/pdfjs-model.js       纯几何：分行、分块、页眉剔除、标题识别（无 DOM，可 Node 测试）
src/client/pdfjs-worker-b64.js  生成物：worker 源码 base64（用 Blob URL 启动，避免跨源）
assets/pdfjs/{cmaps,standard_fonts,wasm}   按需加载的 cMap / 标准字体 / JPX 解码器
```

Host 新增：`/api/probe`、`/api/raw`、`/api/chunk`、`/api/static/*`、`/api/lite/{annotations,translate,explain}`。

### 踩坑

- **`<script src>` 到 `dsh-app://` 源同样不可靠**（和 `<img src>` 一样），所以先 `fetch` 文本再造 Blob URL 注入。
- pdf.js 的 worker 是 ES module，必须用 Blob URL + `type:'module'`，不能指望文件路径。
- `require.async('./client.pdfjs.js')` 依赖插件 bundle 的挂载方式，跨版本不可靠 —— 改为插件自有路由 + 全局变量。
- 备选渲染下没有 Host 页模型，所以翻译/解释改走 `/api/lite/*`（客户端把块文本送上来）；整本预翻译在浏览器模式下禁用。
- 只支持 PDF：DOCX 的版式由 Host 的 Python 排版引擎重建，pdf.js 不处理 DOCX。

## P9 术语库（中英对照沉淀）

### 要解决什么

长文档是分块翻译的，每块都是独立一次模型调用，没有任何机制保证 `Queue Pair` 在第 106 页和
第 1800 页译法一致。**术语漂移比偶发的句子生硬更伤可读性**：读者读到后面会怀疑「这是不是另一个东西」。

术语库把每个术语钉死成一个译名，翻译时强约束，于是同一份标准里同一个词永远是同一个译法。

### 数据在哪

`<文档缓存>/terms-zh.tsv`，跟标注一样**随文档走**：

```
en <TAB> zh <TAB> status <TAB> source <TAB> page
Queue Pair	队列对	confirmed	manual
Work Request	工作请求	candidate	ai
```

- `status`：`confirmed`（参与翻译）/ `candidate`（待确认，不参与）；
- `source`：`kb`（文档自带术语章）/ `ai`（生成）/ `manual`（手填）/ `import`（导入）。

### 种子：建过知识库就自带术语清单

`seedFromKb()` 直接读该文档 KB 的 `glossary.tsv`——建库时已经从标准自己的术语章抽出了
「术语 + 英文释义 + 页码」，正好是译者要的清单，只差中文。首次打开术语面板自动落成候选行。

实测：IB Vol1 的 260 条词条，32 ms 内全部成为候选。

### 强制生效：改一个词，全篇一致

`translationKey(text, lang, model, glossaryFingerprint)` 把**术语表指纹**算进缓存键。
确认一条术语 → 指纹变 → 旧译文自动失效 → 重新翻译。

**证明「真的按术语表翻」而不是只换了缓存键**：故意给三个术语指定带缩写括号的罕见译法，
同一条英文句子翻译前后对比：

| | 译文 |
|---|---|
| 无术语表 | 完成队列条目包含工作请求标识符和操作码。 |
| 有术语表 | 完成队列条目（CQE）包含工作请求（WR）标识符和操作码（OpCode）。 |

3/3 全部按指定译法输出——这种带括号缩写的写法模型不会自发产生。

### AI 生成候选：带释义，因为标准里的词不能只看词面

`generate()` 把英文词条**连同 KB 里的英文释义**一起发给模型。原因：`Binding` 在 IB 里是
「把一段虚拟地址范围关联到内存区域」，照词面会译成「绑定」。带着释义才能选对义项。

IB 实测前 12 条（全部合理，缩写保持原样）：

```
Active                   -> 主动
Address Handle           -> 地址句柄
Address Vector           -> 地址向量
Asynchronous error       -> 异步错误
Automatic Path Migration -> 自动路径迁移
Base LID                 -> 基本LID
AETH / AM / B_Key        -> 原样保留
```

### 面板（侧栏「术语」页签）

- 顶部：`已确认 / 待确认 / 生效` 计数，一键「生成候选」（每批 60 条，循环到没有待生成项为止）；
- 检索框 + 「待确认 / 全部」切换；
- 每行：英文词条 + 页码 + 状态 + 中文输入框；`✓` 保存并生效（回车同效），`✕` 删除；
- 「导出」把术语表写成 `<文档名>-terms-zh.tsv` 存到文档旁边（不依赖剪贴板，路径直接显示）；
- 「导入」展开文本框粘贴 `en<TAB>zh`（导入是**合并**，不会把已确认的术语打回候选）。

### 实测汇总

| 项 | 结果 |
|---|---|
| KB 种子 | IB 260 条候选，32 ms |
| 手工确认 + 翻译 | 译文按指定译法输出 |
| 缓存失效 | 确认术语后同一句重新翻译、结果改变 |
| AI 生成 | 12 条，1.2 s，术语准确、缩写保留 |
| 导出落盘 | `samples/test-protocol-terms-zh.tsv`，208 B，UTF-8 |
| 导入合并 | 4 → 6 条，已有确认状态不被覆盖 |

### 踩坑

- 术语表路由一开始只从 query 取地址，POST 的地址在 body 里 → 全部 action 静默失败；改为按方法分别取。
- 导出响应不带 `entries`，前端 `apply()` 直接把列表清空了 → 改为「缺失字段不覆盖」。
- 「生成候选」只产生候选、不影响翻译指纹，却触发了整页重译；改为生成后不刷新译文。

## P10 资源与缓存治理 + 测试落地 + client.js 拆分

### 测试（`npm test`）

> 这一轮落地时是 112 项、四套；现在已扩展到 **205 项、9 套**（见文件顶部「当前状态」）。

当时四套：语法（39 个源文件）、客户端 bundle 冒烟、浏览器渲染几何、HTTP API、Python 知识库构建。

- `tests/run.mjs` 串起全部；Host 未运行时 API 套件 `SKIP` 而不是失败；
- `tests/bundle.test.mjs` 用桩加载器 + 桩 React 真正执行构建产物，验证它注册了正确的包 id、`factory` 返回 `{inject, apply}`、`apply()` 能跑通、tab 只认 pdf/docx；
- 负向验证：故意写坏一个源文件 → `FAIL` 且退出码非 0。

**顺带修掉一个真 bug**：Windows 下 `python` 的 stdout 是 GBK，而 Host 按 UTF-8 解析 JSON 行——任何带中文路径或中文错误的事件都会解析失败。三个 py 脚本已强制 `reconfigure(encoding='utf-8')`。

### 三个泄漏

| 修复 | 做法 | 实测 |
|---|---|---|
| 渲染源不释放 | `SOURCES` 改容量 2 的 LRU，淘汰时 `dispose()` 释放 pdf.js 文档与 worker | 切文档不再累积 |
| 翻译缓存只增不减 | 每条记录写入术语表指纹；**加载时**与**会话内指纹变化时**双重压缩 | 61 行 → 2 行，单一指纹 |
| 页面模型无上限 | LRU 上限 300 页；可视页由 `IntersectionObserver`（`rootMargin: 1200px` + 前后各 1 页）钉住不淘汰 | 长文档内存封顶 |

另加可观测性：客户端每次打开文档上报资源快照（sources/models/pinned），写入 `/api/diag`。

### client.js 拆分

`client.js` 从 3276 行单文件拆成 `src/client/` 下 23 个模块（含后来新增的 `panels/thumbs.js`、`panels/diagnostics.js`、`boundary.js` 等，现在共 28 个），`build.mjs` 用 esbuild 打回**单个** `client.js`（约 159 KB）——DSH 的 Client 半边要求一个经典脚本注册一个 factory，拆的是维护性，不是运行时。原文件保留在 `legacy/client.monolith.js`，出问题可一行回滚。

**关键设计**：React 不能在模块里 `import`（ES 模块求值早于加载器交回 `require('react')`）。改为入口 `initRt(require('react'))` 绑定，各模块从 `rt.js` 取一个**活代理**，所以 `React.useState`、`h(...)` 的写法一字未改。`Boundary` 是例外：`class extends React.Component` 必须在首次渲染时才创建。

切分由 `tools/split-client.mjs` 完成（按顶层声明物理切块 → 分配模块 → 扫描符号自动生成 import），可重复执行、可审计。

| 模块 | 行数 |
|---|---|
| `reader.js` | 872（当时；现在约 1,140 行） |
| `sources.js` | 319 |
| `hooks.js` | 294 |
| `components/sheet.js` | 277 |
| `panels/terms.js` | 258 |
| `panels/kb.js` | 177 |
| 其余 17 个 | 均 < 160 |

## 搜索重做 + 页面缩略图

### 搜索（浏览器式）

旧的搜索只是在 `pages_clean` 上逐行找子串，只能给页码——**命中位置无法映射回页面的词框**，所以画不出高亮。

重做后 Host 与客户端用**同一份文本**：`该页所有词用单空格连接`。Host 返回命中在该页文本里的**字符偏移**，客户端用同一公式换算成词索引，再走已有的行合并逻辑画色带。因此高亮是逐词精确的。

| 能力 | 说明 |
|---|---|
| 命中高亮 | 当前页所有命中画黄色带，当前那条橙色+描边 |
| 上一个/下一个 | `‹ ›` 或 Enter / Shift+Enter，循环 |
| 大小写 | `Aa` 开关 |
| 正则 | `.*` 开关，非法表达式返回 `bad-regex` 而不是崩 |
| 全字匹配 | 用 `(?<![\w])…(?![\w])` 而不是 `\b`：`C9-26` 这类标点开头的标识符，`\b` 会错位 |
| 边打边搜 | ≥2 字符自动搜 |

实测：fixture 偏移校验 `pageText[167..172] = "shall"`；`hall` 部分匹配 14 条、全字 0 条；`C9-2` 全字 0 条而 `C9-26` 全字 1 条；1981 页文档首次搜索 4.3 s（建索引），之后 20 ms。索引 `/search/words.txt` 4 MB。

### 页面缩略图

侧栏新增「缩略图」：1981 页文档不再只能靠页码盲跳。

- 新增 **26 dpi** 渲染档位（`DPI_BUCKETS`），每张约 15–21 KB；2000 页合计约 30 MB（40 dpi 会到 50 MB）；
- 客户端**虚拟滚动**：只挂载可视区 ±4 行，按每页真实宽高比累加偏移，滚动条长度诚实；
- 章节标题按 outline 穿插显示，能一眼看到章边界；
- 当前页高亮并随阅读位置自动滚入视野；
- 并发请求由 Host 的渲染队列合并：**16 张冷启动 481 ms、命中缓存 38 ms**（若用 40 dpi 则单张 26 KB）。

### 按钮样式与焦点环

三个问题：
1. `S.btn` 里写死边框 → 每个按钮都是方框，看起来永远"选中"；
2. 鼠标点击后浏览器留焦点环，不会消失；
3. **样式表只注入一次** → 插件热重载后新 CSS 永不生效（我上一轮引入的回归：`ensureStyles` 用了"已存在就跳过"，而页面不刷新时旧 `<style>` 节点还在）。

修法：按钮外观改由 CSS 类承载（`.pr-btn` / `.pr-btn--active`），`:focus` 去掉轮廓、`:focus-visible` 保留（键盘可见、鼠标无痕）；`ensureStyles` 改为**内容不一致就替换**。激活态用「底色 + 内描边 + 加粗」三重信号，任何主题下都能分辨。

## 诊断入口 + 快捷键

### 诊断

「信息」面板底部新增可折叠的「诊断」：

- **运行时**：渲染源 N/2、页面模型 N/300（钉住多少）、pdf.js 是否加载、上次资源快照；
- **最近错误**：客户端上报的错误（类型 + 消息），有错误时「信息」页签显示 `⚠ N`；
- **慢请求**：`/api/diag` 里 ≥400ms 的请求；
- **复制诊断**：一键复制 JSON，便于贴给协作者。

在此之前客户端错误只能靠 curl `/api/diag` 看，界面上完全不可见。

### 快捷键

改成**窗口级监听**（原来挂在滚动容器上，点过按钮后焦点离开就失效）：

| 键 | 行为 |
|---|---|
| `Ctrl+F` | 打开搜索并聚焦输入框 |
| `Enter` / `Shift+Enter` | 下一个 / 上一个命中（搜索框内） |
| `Esc` | 关闭浮条、退出搜索 |
| `j` / `k`、`PageDown` / `PageUp` | 下 / 上一页 |
| `Home` / `End` | 首 / 末页 |
| `n` / `p` | 下 / 上一**主要章节**（见下） |
| `b` | 双语对照开关 |
| `t` / `g` | 术语 / 知识库面板 |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | 放大 / 缩小 / 适宽 |

安全边界：焦点必须在**本阅读器内**（多个标签页不会互相抢键）；焦点在输入框时不拦截（搜索框自己的键照常）。快捷键清单也写进了「信息」面板。

### `n` / `p` 的判定规则（改过一次）

第一版取「书签里页号比当前大的第一条」。IB 有 2246 条书签，L4/L5 细粒度条目极密，实测**中位跳 2 页**、82 次采样里 40 次只跳一页——等于翻页，用户直接反馈"不准确"。

在真实大纲上把四种策略量化对比（82 个采样页，统计跳过的页数）：

| 策略 | 平均 | 中位 | 只跳一页 |
|---|---|---|---|
| 同层或更浅（第一版） | 2.6 | 2 | 40/82 |
| 严格更浅一层 | 10.7 | 4 | 19/82 |
| **二级标题（采用）** | **15.5** | **7** | **11/82** |
| 三级标题 | 6.7 | 2 | 29/82 |

现在 `n`/`p` 跳到**下一个/上一个二级标题**（`9.6 …` 这种主要章节），文档没有二级标题时自动退到「最浅层 + 1」。算法抽成 `utils.adjacentSectionRow()` 纯函数（生产路径用返回 `{title, page}` 的行，`adjacentSectionPage()` 是只返回页码的薄封装），带 11 条单测（含"密集 L4 大纲不会退化成翻页"）。

顺带修了 `wordRangeForOffsets`：它原先只认 `{ t }` 对象，传字符串会把每个词长度算成 0 并静默返回错误范围；现在两种形态都接受，并有单测覆盖。

### 一次白屏事故（已修，并加了拦截测试）

把 `adjacentSection` 抽成 `useCallback` 后放到了 `onKeyDown` **之后**，而 `onKeyDown` 的依赖数组里写着它：

```js
const onKeyDown = React.useCallback(fn, [..., adjacentSection])   // 依赖数组在调用时立即求值
const adjacentSection = React.useCallback(...)                     // const 还处于暂时性死区
```

首次渲染即抛 `ReferenceError: Cannot access 'adjacentSection' before initialization`，整个阅读器变错误卡片。

**错误边界按设计工作了**——面板没白屏，而是显示错误卡片 + 上报 Host，所以能直接定位。

但这类 bug 必须被测试拦住，新增 `tests/hooks-order.test.mjs`：

- 扫描 `src/client/**` 每个 `React.useCallback` / `React.useMemo` 的依赖数组；
- 若某个依赖名在同文件里由 `const`/`let` 声明于**更靠后的行**，判失败；
- 理解 `const [a, b] = React.useState()` 这种解构；
- **带负向自测**：先证明检测器能抓到合成的坏代码，再信任"干净"的结果。

验证方式是把 `reader.js` 改回原来的错误顺序，再用检测器跑一遍：

```
clean file problems: 0
broken file problems: [{"name":"adjacentSection","hookLine":614,"declaredLine":696}]
DETECTED the shipped bug
```

### 按标题定位，而不只是跳到页

按 `n` 原来只滚到目标页的**页顶**——那里往往是页眉和上一节的末尾，真正的标题可能在页面中下部甚至屏幕外。

现在改成两段式：

1. **先落到页顶**（立刻可见，永远正确，即使后续步骤失败也不至于把人甩在原地）；
2. **页模型到达后再滚一次**，把标题所在行放到视口 32% 高度处——标题明显是"你落地的位置"，同时下面的正文内容仍可见。

难点是**在页内找到标题**：大纲标题和排版后的词很少逐字相同（`9.6.1.1.2 BTH:Destination` vs `9.6.1.1.2 BTH: Destination`）。`utils.headingOffset()` 的做法：

- 两边都归一化成小写 token 序列（标点统一成空格）；
- 按**从长到短的前缀**匹配（最长 6 个 token），避免同页上措辞相近的正文行抢先命中；
- **拒绝位于页眉区的匹配**（`y ≤ 0.06`）——那是每页重复的章名，不是要跳的标题；
- **拒绝全数字的前缀**（`9.6` 会命中页内任何 `9.6.1.1.2`，等于没定位）；单 token 还要求落在页面上部 70% 内。

真实文档验证（IB Vol1，326 个二级以上标题）：**100% 全部定位成功**，偏移中位 0.31、最大 0.83——其中 4 个标题位于页面 80% 以下，正是过去会跑到屏幕外的那些。

目录树的点击也走同一套逻辑（`OutlineNode` 现在把 `node.title` 一起传出去）。

## 术语批量确认 + Agent 接入

### 批量确认

260 条术语逐个点确认不是审校，是打字。现在的流程是：**模型提议 → 人扫一眼 → 一次性接受 → 修少数错的**。

- 面板新增「全部确认（N）」，只确认**已有中文**的行（没中文的没东西可确认，跳过）；
- 路由 `POST /api/terms {action:'confirm'}`，带 `en` 则确认单条，不带则全量；
- **幂等**：确认过的行不再计数，二次调用返回 0（有测试）。

实测（IB Vol1）：确认前 24 条生效 / 236 待审 → 一次点击后 **260 条全部生效**，二次调用 0 变更。

### `protocol_terms` 工具

第五个 Agent 工具，`op` 覆盖完整流程：

| op | 用途 |
|---|---|
| `list` | 看术语表 + 计数（可 `q` 过滤） |
| `lookup` | 翻译前查这个英文词在读物里的既定中文名，并标出 `[confirmed]` / `[proposed]` / 无条目 |
| `add` | 记录修正，**立即确认生效**（来源标 `agent`） |
| `generate` | 给还没有中文的条目提议译名 |
| `confirm` | 一次性接受所有已有提议 |

设计意图写在工具描述里：**别自己造译名**——错的术语会污染这份文档的每一页翻译。`lookup` 会区分「已确认」「仅提议」「库中没有」，模型据此决定是直接用还是该 `add`。

系统提示词也加了一条，要求翻译前先查。

### 顺带修掉一个静默的数据不一致

`save()` 现在会先做**大小写无关去重**（`dedupeEntries`），因为解析器本来就是这么去重的。

不这样做的话，内存里可以同时存在 `AM` 和 `am` 两行，文件也写两行，但下一次重启加载时会被折叠成一行——**术语数量会凭空少一条**。合并时保留「已确认」状态和非空中文，不丢审校成果。

这是我在核对真实文档"内存 260 / 重载 259"时发现的：受控实验证明增删存取本身没问题，差异来自这个重复行类别。

## P11-1 常驻渲染进程（性能深挖）

**问题拆解**（1981 页 IB 规范，144 dpi，冷页，端到端 729 ms）：

| 阶段 | 耗时 | 是否需要每个请求都付 |
|---|---|---|
| python 进程启动 | 56 ms | ❌ |
| `import pymupdf` | 177 ms | ❌ |
| 打开 PDF | 200 ms | ❌ |
| 渲染 + PNG 编码 | ~60 ms | ✅ 这是唯一真实工作 |

**约 430 ms / 729 ms 全是重复启动成本。**

### 做法

`py/render_server.py` + `src/host/render.js`：

- stdin/stdout 各一行 JSON；`{id, op:"render", cache, pages, dpi}` → `{id, event:"image"|"done"|"error"|"warn"}`；
- PyMuPDF 文档句柄按 cacheDir 常开；`doc.json` 的 mtime+size 变化时自动重开（`--force` 重建后不会返回陈旧图）；
- **懒启动**：第一次要渲染才起进程，空闲 5 分钟自动停（服务端还有 600 s 兜底自杀）；
- **崩溃恢复**：进程死了，在飞的请求被 reject，下一个请求重新拉起；
- **熔断**：连续 3 次启动失败就永久走兜底，避免每页都付一次注定失败的 spawn；
- **保留一次性 spawn 作为兜底**：常驻进程起不来只损失速度，不影响正确性；
- `index.js` 的 `root.effect` 在卸载时 `dispose()`，热重载不留孤儿进程。

### 两个质量决策（不只是「更快」）

**① 原子写**：先写 `.tmp` 同级文件再 `os.replace`。原实现 `pix.save(target)` 直接写目标文件，崩在中间会留下截断的 PNG——而 Host 判定「文件存在且非空」即视为有效缓存，此后会一直提供坏图。

**② 按页选色彩空间**：先用 36 dpi 小图探测彩色像素比例（约 1 ms），纯文字页用灰度渲染，含彩图的页仍走 RGB。
- 灰度文字页视觉上与原图无差别（本来就是黑字白底），但编码快一倍、文件小一半；
- 实测 IB 前 400 页里 234 页判为彩色（0.5%–5% 像素带色），这些页保色；
- 用 RGB 且被判定为「全数字前缀」的匹配不会被当锚点——同一类防误判思路。

### 实测结果

| 场景 | 基线 | 现在 | 提升 |
|---|---|---|---|
| 冷页 144 dpi | 729 ms | **92 ms** | **7.9×** |
| 冷页 110 dpi（1x 屏实际请求值） | — | **74 ms** | 达标 < 80 ms |
| 冷页 198 dpi（2x 屏） | — | 130 ms | 受 PNG 编码限制 |
| 缩略图 26 dpi | — | 49 ms | — |
| 8 页并发冷渲染 | 1334 ms | 442 ms | 3.0× |
| 热缓存 | 31 ms | 17–31 ms | — |

单页文件也变小了（灰度页 122 KB vs 原 RGB 259 KB）。进程占用：1 个 python ≈ 44 MB。

### 顺带调小的两个常数

- **合并窗口 20 ms → 4 ms**：一屏的请求本来就在同一批到达，20 ms 只是给单页请求白白加延迟。
- **PNG 压缩级别选 2**（Pillow）：实测 110/144/198 dpi 下比 MuPDF 自带 PNG 写器快 40%，体积只大 17–24%；级别 1 快几毫秒但大 45%，级别 4 更慢且不省空间。

### 验收方式

- `tests/render-server.test.mjs`（19 项）：协议能跑通、坏输入不杀进程、页码越界只告警、缓存命中不重渲染、不残留 `.tmp`、缺解释器时抛错而非挂死、连续失败触发熔断、**线上 `fallbacks: 0`**（证明走的是常驻路径而不是兜底）。
- `/api/diag` 的 `render` 字段实时暴露 `sessions / requests / pages / failed / fallbacks`。

## 2026-12-11 回归审计与修复

用只读审计员对全部 29 条路由、8 个面板、全部快捷键、错误路径做了一遍实测，报告在 `docs/AUDIT.md`（40 项发现）。已修：

### 严重（会丢数据 / 安全）

**R1 · 知识库注册表被同内容副本顶替，删除会丢原文档注册**（已复现并修复）

`kbId` 只由内容哈希决定，注册表却以 `kbId` 为主键 upsert。于是同一份标准从两个路径打开时，后建库者覆盖前者的记录；删掉副本的 KB 会把原文档的注册一起删掉（目录还在，但没人引用）。

修法：**目录仍按内容寻址共享**（同样的字节不必建两次库），**注册表按规范化路径一条**。`remove` 发现还有别的路径指向同一目录时只删注册、不删目录，并返回 `shared: true`；UI 上标出「与另外 N 份同内容文档共用」。

**R2 · `/api/raw` 是任意本地文件读取器**（已修复）

该路由只做地址解析 + stat + 流式返回，没有任何扩展名校验，还把 `content-type` 写死 `application/pdf`。实测 `GET /api/raw?address=<package.json>` 返回 200 + JSON 内容 + 标成 PDF。

修法：换成**允许列表**（`.pdf` / `.docx` / `.doc`），其余返回 `415 unsupported-format`，并按扩展名给正确 media type。

**R3 · 删除操作一键无确认**（已按用途分级修复）

审计时统一加了 `window.confirm`，但实际用下来这套做法不对：

- **标注删除不再确认**。重画一条高亮是两秒的事，每次删除都弹窗，成本高于它挡住的误触。更糟的是原生对话框由桌面壳渲染，标题会显示宿主应用的包名（`@deepseek-ai/dsh-desktop`），看起来像崩溃报告。
- **知识库删除 / 术语删除仍要确认**，因为前者会 `rm -rf` 一个目录、后者会改变整篇译文，但确认改成了面板内的**行内确认条**（`ConfirmInline`）：问题就显示在被删对象那一行下面，不弹任何对话框。

结论写进代码注释：**能两秒重做的操作不该弹窗；不能重做的才挡一下，而且要挡在界面里而不是系统对话框里。**

### 功能缺陷

| 编号 | 问题 | 修法 |
|---|---|---|
| R4 | `authMode: strict` 下 pdf.js 备用路径与诊断上报缺 token（401） | `api.fetchAuthed()` 统一带 `x-pr-token`，`sources.js` 三处 + `diagnostics.js` 两处改用它 |
| R5 | 搜索的 `Aa`/`.*`/`全字` 开关「慢一拍」：点开关后当次搜索仍用旧标志（闭包拿到的是上一次渲染的状态） | `run()` 显式接收 `{caseSensitive, regex, wholeWord}`，开关回调把 `next` 传进去 |
| R6 | Agent 工具 `protocol_doc` 的 `limit` 被忽略（把数字当选项对象传，`Number(options.limit)` 取到 `undefined`） | 改成 `{ limit }`，并加单测锁住「传下去的确实是 7」 |
| R7 | 主动停止翻译后状态被写成 `partial` + 一堆「missing in model output」 | `finished` 先判 `signal.aborted`，写 `aborted` 并清零 `failed`/`errors` |
| R8 | 焦点在 `body` 时所有已挂载阅读器都会响应快捷键 | 引入 `ACTIVE_READER`「最后获得焦点的阅读器」作为唯一键位所有者 |

### 文档与实现不符（14 项，已逐条校正）

已在 `PLAN-V2.md` 顶部加状态表（哪些真做了、哪些没做）、`PROGRESS.md` 顶部加「当前状态」表（版本/测试数/模块数/延迟/工具数），并修正了：已删除的 `/api/describe`、「尚未做 UI 按钮」、40 dpi 缩略图、±10 钉住、23 个模块/872 行、9 条单测、`protocol_terms` 的 op 列表、`DETAIL.md` 工具清单漏第 5 个工具、「换设备标注不漂」与自身矛盾、「无待做阶段」等。

## 2026-12-14 P0 优化（竞品对比之后，全部已实测）

来源：`docs/COMPARISON.md` 的三条赛道调研（阅读器 / 翻译 / RAG）。P0 五项全落地，另外在实测过程中发现并修了三个不在清单里的真缺陷。

### P0-1 · 注释写回真 PDF ✅

- `py/annot_export.py`：读 `annotations.jsonl` 的归一化矩形 → `page.add_highlight_annot(quads)`，颜色/评论从 `PALETTE` 映射，`save(garbage=3, deflate=True)` 到临时兄弟文件再 `os.replace` 原子落盘；**源 PDF 只读**，输出 `<名称>-annotated.pdf`。
- `POST /api/annotations/export`：取 `annotations.list` → 导出；无标注返回 `no-annotations`，非 PDF 返回 `not-pdf`，源文件不存在返回 `missing-source`。
- 标注面板顶部加「导出到 PDF」按钮 + 内联状态（成功显示路径与条数，失败显示原因）。
- 实测（12 页 fixture，2 条标注含中文评论）：`applied: 2, skipped: 0`，PyMuPDF 回读 2 个 `Highlight` 且评论原样；**源文件 SHA 未变**；只增约 2.4 KB。

### P0-2 · 术语注入修复（含缓存键 bug）✅

**先修了一个更严重的 bug：确认术语后，已缓存的译文全部读不出来。**
`translationKey` 在写入侧带 `glossaryFingerprint`，但 `docs.js` 的 `translationsOfPages` 与 `liteTranslate` 两处读取侧**没带**，于是 264 条术语确认后，`translate/blocks` 返回 `translations: 0, missing: 51`，而 `zh.jsonl` 里明明有 51 行。改法：两处都传入 `glossaryFingerprint`，并加测试锁住「docs.js 所有 `translationKey` 调用都必须带指纹」。

**再修术语匹配本身**（`translate.js`）：
- 旧的 `haystack.includes(term)` 改成 `findGlossaryHits`：**词边界**（`[a-z0-9_]` 而非 `\b`，`_` 也算词内，所以 `Key` 不会命中 `P_Key`、`Multicast` 不会命中 `multicast_check`；`Gb/s`、`C9-26` 这类带标点的仍能命中）+ **按「出现次数 × 词长」排序**，上限从 60 提到 80。
- 实测（60 页批次）：旧规则命中 169 条、被 `slice(0,60)` 砍掉 109 条、含 10 条子串假命中（`AM`/`RC`/`UC`…）；新规则在真实数据上假命中 0。

### P0-3 · Smart Jump（引用变可点击页锚）✅

- `src/host/refs.js`：`sectionIndex` / `buildRefIndex` / `pageRefs`。解析四类引用：`Figure N`、`Table N`（KB 的 `figures.tsv`/`tables.tsv`，**无 KB 时回退扫描页模型**）、`9.4.6` 式章节号（outline 标题前缀）、`C9-26`/`o9-26` 式条款号（`clauses.jsonl`）。**只把能解析到真实目标的引用**标成可点击——版本号 `1.4.1` 这类不存在的号不会变成链接。
- `GET /api/refs?address&page`：目标索引每文档建一次，按 KB 指纹失效；并发请求**合并到一次构建**（实测 3 页并发共 994 ms，之后 5 ms/页）。
- 客户端：`usePageRefs` hook → `PageSheet` 给引用词加下划线、悬停显示 `Figure 8 → p.104 · IBA Network Components`，点击 `jumpToPage`；**拖选时不会误跳**（`selection.isCollapsed` 判断）。
- 实测（IB 1981 页）：p.291 解出 `9.4.6 / C9-25..C9-28 / o9-19`，p.176 解出 `Table 10 / Table 11 / 5.2.7 / 9.3.4→p265`，p.104 解出 `Figure 8 / Figure 9`；全 KB 采样 718 个图/表条目定位率 **100%**。
- 参考：Sioyek 的 Smart Jump。

### P0-4 · 答案侧引用校验 ✅

- **键选 `blockId`，不是条款号**：实测 7353 条条款里 `requirement` 类只有 37% 带编号，且 1096 个编号被多条条款共用；`blockId` 100% 覆盖且唯一。
- `protocol_doc` 的 `page`/`section` 行、`protocol_kb` 的 `clauses`/`figures`/`tables` 行统一输出 `[p.291 b=p0291b012]`；`figures.tsv`/`tables.tsv` 新增 `blockId` 列（旧 KB 缺列时优雅省略）。
- `protocol_kb` 新增 `op: "verify"` + `POST /api/kb/verify`：接受 `[{blockId, page?}]`，返回 `valid`（带实际文本）与 `invalid`（`unknown-block` / `page-mismatch` / `missing-block-id`）。非条款块也能按 `p<page>b<n>` 读页模型验证（标题、普通段落都行）。
- 工作流 prompt 加了「先抄 `b=`，回答前 verify，BAD 就改」。
- 实测：`p0426b006` 对 → valid；`p0001b999` → `unknown-block`；`p0426b006` 声称 p.1 → `page-mismatch, actualPage 426`。

### P0-5 · 译后术语覆盖校验 ✅

- `missingGlossaryTerms(glossary, source, translation)`：源文命中的术语中文若没出现在译文里就报出；**容忍**：缩写/单位/标识符（`IBA`/`I/O`/`Gb/s`）保留英文不算漏，因为技术中文里 `IBA子网` 是正常写法；普通词（`Host`、`Queue Pair`）保留英文仍算漏。
- `GET /api/translate/blocks` 返回 `termMisses`；工具栏出现「术语未命中 N」，悬停列出 `en → zh`，点击 → `POST /api/translate/retry`（先 `invalidate` 这些块的缓存再只重译它们）→ 下一轮轮询即可看到新译文。
- 译文块在右栏对应段落左侧加黄色标记线，`title` 写明未命中项。
- 实测（真实 239 条缓存译文）：修掉 `_` 边界后只剩 **1 条真漏**（某段把 inbound packet 的「数据包」整个丢了），其余 6 条是 `P_Key`/`multicast_check` 的假命中——已修正。

### 附带修复（不在 P0 清单里，都是实测时发现的）

| 问题 | 根因 | 修法 |
|---|---|---|
| **KB 表格全部丢失（655 → 0）**，图只剩 327（少 1–9 号） | `figure-dash` 的 `[\dA-Z]+[-.]?\d+` 把纯数字 `Figure 8` 也吃掉，`table-dash` 同理；而只采用**一个**最匹配的 family，`table-plain` 又没定义 → 修正正则后表格 family 一个都不匹配 | `figure-dash`/`table-dash` 改为真正带分隔符或字母前缀（`4-1`/`A1`）；**新增 `table-plain`**；跳过「List of Figures/Tables」里带点导引的行；KB 测试补「table convention detected」「tables extracted」两条断言 |
| **PDF 被阅读器锁住无法覆盖**（改 fixture 时 `Permission denied`） | `/api/raw` 的 `createReadStream(...).pipe(res)` 在客户端中断时没有销毁源流（pdf.js 切换渲染器/关标签会中断），Windows 句柄泄漏 | `res.on('close')` 时 `stream.destroy()`，`stream.on('error')` 安全收尾 |
| `TranslationPage` 的 `translate-layout` 诊断永远不上报 | `report()` 里引用了尚未声明的 `rows`，ReferenceError 被 catch 吞掉 | 把诊断块移到 `rows` 构建之后 |

### 测试

新增/扩充：`tests/glossary.test.mjs`（25 项）、`tests/annot-export.test.mjs`（14 项）、`tests/refs.test.mjs`（27 项）、`tests/citations.test.mjs`（26 项）、`tests/utils.test.mjs`（+6 项 `buildRefLookup`）、`tests/kb.test.py`（+2 项）。合计 **329 JS + 28 Python**，全过。

## 2026-12-15 P1 优化（全部已实测）

来源：`docs/COMPARISON.md` 的 P1 五项。KB version 3（表格矩阵 + 术语候选）。

### P1-6 · 表格单元格回填 ✅

- **不重开 PDF、不引模型**：从页模型已有的块与词框恢复。行 = 垂直重叠的块组；列 = **整表 x 投影**里无词跨越的间隙（同一格内词距可达 0.01，与紧贴列间隙同宽，逐行阈值分不开，全表投影才可靠）；单元格内按 y→x 拼词，换行/多行表头自然合并。
- 表格区域：标题块之后，遇到新标题 / 章节标题 / 正文段落即止；"a. …"、"Note, …" 脚注行单列为 `notes` 而不参与列定义（否则会在左侧凭空多一列）。
- `tables.tsv` 新增 `rows/cols/cells/notes` 四列（`cells` 为单行 JSON 矩阵）；`protocol_kb query kind=tables cells:true` 输出 `| … |` 行；`/api/kb/query?cells=1`；`KB_VERSION` → 3。
- 实测（IB 1981 页，655 张表）：**644 张有矩阵**、42 条脚注、行数中位 6 / 最大 31；建库总耗时 7.4s → **10.3s**（+1.7s 提取，+0.7s 块跳过）。抽查 Table 10/11/12/13/3/2/40/497/498 表头与数据行正确；p.177 正文行被正确截掉，p.1657 脚注归入 notes。11 张空表都是列表页/图内文字等非真实表。
- 测试：`tests/kb.test.py` 7 项（含一个手搭页模型验证换行单元格、两列行、脚注、段落止界）+ `tests/table-cells.test.mjs` 20 项。

### P1-7 · 标注/笔记聚合导出 ✅

- `formatNotesMarkdown` / `formatNotesJson`（`annotations.js`）：按页分组、引用为 blockquote、评论原样、附颜色/状态/词区间；JSON 带 `protocol-reader/notes/1` schema。
- `POST /api/annotations/export-notes`：写 `<名称>-notes.md`（或 `.json`）与源文档同目录，临时文件 + rename 原子落盘；`copy:true` 同时返回文本；无标注返回 `no-annotations`；源文档不动。
- 侧栏「标注」顶部新增「导出笔记」按钮（`导出到 PDF` 保留）。
- 测试：`tests/notes-export.test.mjs` 27 项（格式化纯函数 + 真机写文件/删除后回读）。

### P1-8 · 跨文档翻译记忆（TM）✅

- `~/.dsh/protocol-reader/tm/<lang>.jsonl`；key = `sha1(lang + model + 规范化源文)`（NFKC + 空白折叠，**保留大小写**）——**与术语基无关**，所以换文档/改术语后仍可复用。
- **术语门控**：TM 命中后先用 `missingGlossaryTerms(当前术语表, 源文, TM 译文)` 检查；若确认过的术语没被采用 → 拒绝复用，回退模型重译。这样 TM 不会绕过「确认术语后强制统一」。
- `ensure()`：文档缓存（按指纹）→ TM（按文本）→ 模型；TM 命中会写入文档缓存；`translateText`（划选翻译）同样走 TM；`invalidate()`（术语未命中重译）同步 `tmForget`，避免坏译文被复用。
- 实测/测试：`tests/translation-memory.test.mjs` 29 项——第二文档 0 次模型调用；矛盾记忆被拒、合规记忆被用；invalidate 后重新调用模型；划选译文二次 0 调用；空白差异命中、大小写不命中。
- 已知边界：没有模糊匹配（P2-12）；TM 不设过期/人工修正入口；首次启用时旧文档缓存会在下次 `ensure` 回填进 TM。

### P1-9 · 引用预览副窗（Portal 简版）✅

- `refs.js` 的图/表/条款目标现在带 `targetBlockId`（无 KB 回退扫描时同样带上）；章节引用无块号 → 预览取目标页第一个标题。
- `src/client/components/ref-preview.js`：悬停引用词 320ms 后弹出卡片——`图/表/条款/章节` 徽标 + 标签 + 页码 + 目标页 110dpi 缩略图（fetch 取 blob）+ 目标块文本（图注/表题/条款/标题，最多 420 字）+「跳到此页」；结果按 `address|page|block` 缓存（上限 60），图片 blob 卸载时 revoke。
- 交互：跨同一标签多个词不重排、移出 160ms 后收起、移入卡片取消收起；卡片 `position:fixed` 不被页面 sheet 裁切；拖选时点选判断保留（`selection.isCollapsed`）。
- 测试：`tests/refs.test.mjs` 新增 targetBlockId / 修复 fixture 页引用断言；`tests/bundle.test.mjs` 断言 bundle 含 `data-pr-ref-preview`。

### P1-10 · 自动术语抽取（正文 → 候选）✅

- `build_term_candidates`（`kb_build.py`）四种信号：`Term: …`、`Term is a/an/the …`、`Term refers to/means/denotes/is defined as …`、`Expansion (ACR)`。**只抽正文**：块在表格区域内/标题/表格标题直接跳过；条款号（`C1-01:`、`9.6.1.5:`）被排除；定义必须是完整句（句末 `.`/`;` 且 ≥3 个词）；缩略词首字母须与展开词匹配（`BootAgent (OS)` 被拒）；定义只保留首句；按「出现次数 × 信号权重」排序，上限 120。
- 产物 `terms-auto.tsv`（term/kind/page/count/definition）+ `REPORT.md` 计数 + `kb.json stats.termCandidates`。
- 接入既有流程：`terms.load()` 首次先种 glossary 再种 auto（`source:'auto'`，仍是 candidate）；`POST /api/terms {action:'seed-auto'}` / 面板「补充候选」/ `protocol_terms op seed-auto`（已删除的候选可单独补回，重复调用 added=0）；随后走「生成候选 → 全部确认」。
- 实测（IB）：**120 条**候选，前 15：Send / BIS / Booting platform / EE / RO / DM / CSP / SDP / RoCEv2 / DA / IP / CQ / Configuration management / Endport / Invalid Request；噪声已从首版（Bits/Field/Platform/Node/…）清掉。
- 测试：`tests/kb.test.py` 12 项（真机 + 手搭页模型 9 项）+ `tests/auto-terms.test.mjs` 16 项。

### 测试与回归

本轮新增 `tests/table-cells.test.mjs`、`tests/notes-export.test.mjs`、`tests/translation-memory.test.mjs`、`tests/auto-terms.test.mjs`，扩充 `refs`/`bundle`/`kb.test.py`/`geometry`。全量 **432 JS + 57 Python** 全过；真实 IB KB 已按 v3 重建（10.3s，644/655 表有矩阵）。fixture 生成器 `samples/make_test_pdf.py` 补了 3 张真表（含脚注/多行），让测试有真表可抽。

**顺手修的两处**：

- `kb.json` 的 `builtAt` 从「秒级」改为 **毫秒级 ISO**（`datetime.now().astimezone().isoformat(timespec="milliseconds")`）。原来小文档重建可能在**同一秒**内完成，`builtAt` 不变 → 测试/面板的「等新构建落地」轮询会一直等到超时（auto-terms 测试首次跑就因此 60s 超时）。`index.sqlite` 的 meta 同步改。
- `tests/citations.test.mjs` 的等待条件不再用 `|| tables >= 3`（那会在重建开始前就返回旧记录）；改为只认 `builtAt` 变化。

## 2026-12-17 P2 优化（语义召回 / 模糊 TM）

来源：`docs/COMPARISON.md` 的 P2 清单。KB version 4（新增 `table` 标记）。测试方式同日改为自带内嵌 Host。

### P2-11 · 语义召回（FTS5 + 向量双路 + RRF）✅

**做了什么**

- `py/embed.py`：本地 ONNX 编码器。默认 `multilingual-e5-small`（384 维，量化 113MB，放 `~/.dsh/protocol-reader/models/multilingual-e5-small/`：`tokenizer.json` + `onnx/model_quantized.onnx`；从 hf-mirror 下载；`--model` / `PROTOCOL_READER_EMBED_MODEL` / 配置 `embedModelDir` 可换）。`encode` 读 stdin 的 `{texts,prefix}` 输出 `{vectors,dim,model}`；`build` 写 `semantic.sqlite`（meta + `clause_vectors(id, blockId, page, section, kind, vec BLOB)`），`status` 返回 `{available, version, model, dim, clauses, builtAt, buildMs, bytes, stale}`。e5 前缀：`query: ` / `passage: `；mean pooling + L2 归一化；最大 512 token。
- `src/host/semantic.js`：`rrfFuse(lists, {k=60, limit})` 纯函数；`SemanticIndex`（`status` 调 python 并缓存 8s、`build` spawn `embed.py build --force`、`encode` spawn `embed.py encode`、`search` 读 `semantic.sqlite` 在 Node 里算余弦 top-k，查询向量按文本缓存 40 条）；`resolveModelDir`。
- `src/host/kb.js`：`query(kbId, {kind:'clauses', q, hybrid:true})` 走 `hybridSearch`——FTS 候选（`max(30, limit*3)`）与语义候选各取 top-N，`rrfFuse` 融合；每行带 `score`/`rf`/`sources`；`semanticStatus(kbId)`、`embed(kbId)`。**任何缺失都优雅降级**：无索引 → `via:'fts5'` + `semantic:{available:false, reason:'not-built', hint}`；无模型 → `reason:'model-missing'`；KB 重建后指纹不符 → `reason:'stale'`（不用旧向量）。
- 路由：`POST /api/kb/embed {kbId}`（同步等到建完，返回 `{ok, clauses, dim, ms, bytes, threads}`）、`GET /api/kb/semantic?kbId=`、`GET /api/kb/query?...&hybrid=1`、`/api/kb/info` 附 `semantic`。
- `protocol_kb`：`op:'embed'`、`query` 增加 `hybrid: true`（仅 `kind:'clauses'` 生效）；`op:'info'` 打印语义索引状态；hybrid 结果每行标 `(kw#n+sem#m)` / `(sem#n)`，摘要注明 `via hybrid (...RRF)` 或降级原因；prompt 段落也提示何时用 hybrid。
- KB 面板：显示语义索引状态（已就绪 N 条/未构建/已过期/未检测到模型）+「构建语义索引」按钮（构建期间按钮 busy，约 5 分钟；关键词检索照常可用）。

**检索质量从哪来（关键，实测）**

- **只嵌入"像句子的条款"**：`clauses.jsonl` 7353 行里，488 行是表格区域内碎片（`table:true`，由 `kb_build` 依据表区域标记；`KB_VERSION=4`）、535 行目录（点引导线）、275 行短全大写标题、47 行图表残留（`/* … */` 伪代码 7、短属性表行 "Name See section X.Y offset size" 34、短标题含 Table/Figure 号 6）→ 实际嵌入 **6005 条**。不筛的版本里中文问题 top-5 一半是 "A18.5.3.1 VIRTUALIZATIONINFORECORD…"/"Remote CM Response Timeout See section…" 这类行。
- **中文问题**（IB 实测，FTS 0 命中）："为什么收到坏包后不能发送否定确认？" → hybrid 前 5 出现 `p.420 If a packet is detected with an invalid length, the request shall be an invalid request and it shall be silently dropped…`、`C9-93`、`p.420 …silently dropped by the responder…`；"队列对在什么情况下会被置为错误状态？" → `p.361 b) It may transition the QP and the EE Context to the Error state…`。**英文改写**："what must happen when the header of a received packet is invalid" → `C9-165: The responder shall validate the various fields of the headers…`、`C9-133` 等。
- **已知局限（如实）**：e5-small 中文→英文技术条款召回是"相关但非精确"——"响应方检测到头部校验失败时应该怎么处理？" 的前 5 会是 OpCode/QP/Error 状态等周边条款，不是唯一答案；它的定位是**把关键词找不到的候选带进上下文**，最终结论仍要读原文 + `verify`。单次新查询编码约 1.5s（每次起一个 python 进程，模型加载占大头）。
- **模型对比（实测）**：另下了 `multilingual-e5-base` 量化版（266MB，768 维）在同一批 598 条第 9 章条款上对比——中文有胜有负（"请求方如何知道完成了请求" base 更好；"为什么不能否定确认" small 更好），英文 small 相关性分数更高，且 base 嵌入慢 3 倍（43s vs 14s / 598 条）。结论：**默认 e5-small**；要换模型设 `embedModelDir` 即可，`model` 字段按目录名记录。
- **为什么不用 sqlite-vec**：Windows 下扩展加载未验证、仍是 pre-v1；改为应用层余弦 + RRF，少一个二进制依赖，且 6005 条 × 384 维暴力扫描仅 ~10ms。RRF 只吃排名不吃分数（BM25 与余弦不同尺），k=60。

**性能（IB 实测）**：建索引 6005 条 = **~4.7 分钟**（4 线程，batch 32；同批参数两次实测 281s / 409s，后者与测试并发、CPU 被占；8 线程反而慢 ~40%，batch 64 也更慢——已回退到 4/32 并写进注释）；`semantic.sqlite` ~12.4 MB；单次新查询编码 ~1.5s，之后同文本走查询缓存；hybrid 检索（含读 sqlite 暴力余弦）在 Node 里 ~10ms 级（见下方实测）。

**测试**：`tests/semantic.test.mjs`（55 项）——RRF 纯函数 14 项；`protocol_kb` 工具面 12 项（假服务：embed 参数/调用/摘要/`(kw#1+sem#2)` 标记/降级提示）；实机 18 项（未建索引时 hybrid=fts5+reason、普通查询不变；`POST /api/kb/embed` 建索引；中文问题 hybrid 命中且 blockId 可 `verify`；短语问题双通道融合；重建后 stale → 降级 → 重新 embed 恢复；缺 kbId/未知 kbId 报错形状）。

### P2-12 · 模糊匹配 TM（保守守卫）✅

- **为什么不能只靠 75% 阈值**：实测同一批句子，`The responder shall drop the packet.` 与 `The responder shall not drop the packet.` 的字符二元组 Dice 高达 **0.944**，`packet → packets` 0.986，`responder → requester` 0.853，`if → when` 0.933——只看阈值会把"shall not"的旧译文当成可信复用，在规范文本里是致命错误。
- **规则**：`fuzzyTokens`（NFKC、小写、词边界取 token）→ `fuzzySimilarity`（字符二元组 Dice，默认阈值 `TM_FUZZY_THRESHOLD = 0.75`，可用 `tmFuzzyThreshold` 覆盖，0 = 关闭）**且** `fuzzyGuard`：去掉安全词 `a/an/the/that/which` 后，两边的其余 token 必须**逐个相同且顺序一致**。任何内容词/否定/单复数/情态动词/数字/标识符差异一律不复用（直接送模型）；命中仍须过当前术语表 `missingGlossaryTerms` 门控。
- **实现**：TM 行新增 `source`（规范化原文）；`tmStore` 加载时建 `fuzzy` 池（旧行无 `source` 仍可精确命中）；`ensure()` 顺序：文档缓存 → 精确 TM → 模糊 TM → 模型；模糊命中计入 `reused` 同时计 `fuzzy`，并把该源文作为**精确行**写入 TM（下次直接精确命中，不再模糊）；`translateText`（划选）同样走模糊；`tmForget`/`invalidate` 同步删模糊池记录；`statusOf` 暴露 `fuzzy`。
- **界面**：双语工具栏在 `reused>0` 时显示「记忆复用 N（近似 K）」，悬停说明近似命中的含义。
- **测试**：`tests/translation-memory.test.mjs` 由 29 项扩到 51 项（新增 22 项）——安全词集合、冠词/关系代词变体命中（0 次模型调用、`fuzzy:1`）、命中后学成精确行（`fuzzy:0`）、否定/单复数/主体/条件词/动词/语序全部拒绝、阈值 0 关闭、不同模型不模糊匹配、矛盾术语被门控拒绝、划选模糊命中、`tmForget` 后不再命中。

### 测试基础设施：内嵌 Host（`tests/local-host.mjs`）

这次 DSH 桌面端口（53227）要求登录 token，进程内测试拿不到 → 之前的 `PROTOCOL_READER_HOST` 指向的 64991 已下线，所有 HTTP 测试会 skip 或失败。新增：

- `tests/local-host.mjs`：用真实的 `index.js apply()` 在本地随机端口起同一套插件，只实现插件用到的 Cordis 片段（`effect/inject/get/on/webServer`）；`kbRoot`/`tmRoot` 用临时目录，文档缓存复用 `samples/.protocol-reader`（夹具页模型已在），因此启动很快；不发 LLM（无 `llm` 服务）。`PR_LOCAL_HOST_KB_ROOT` 可指向真实 KB 目录做人工验证。
- `tests/run.mjs`：先 ping `PROTOCOL_READER_HOST`；不通则自动 `spawn` 内嵌 Host（`--port 0` → 随机端口），退出时关闭。`tests/harness.mjs` 的 `HOST` 改为可 `setHost()`，并导出 `EMBEDDED_HOST`；`tests/api.test.mjs` 的 4 项真实 LLM 测试在 `EMBEDDED_HOST` 下报 **SKIP**（不是失败）。
- **结果：不设任何环境变量直接 `node tests/run.mjs` → 511 通过 / 4 跳过，57 Python 全过，~21–26s。** 真实 Host 可达时仍优先用真实 Host（行为不变）。
- 注意：内嵌 Host 的 KB 是临时目录，测试里的 KB 重建/embed 都在临时目录里做（`semantic.test.mjs` 的 stale 篡改仅在 `EMBEDDED_HOST` 下执行）。

### 顺手修/改进

- `kb_build.py`：`build_clauses` 增加 `table:true` 标记（表/图区域内块），并在 `captions` 之后构建以便拿到表区域；`KB_VERSION` 3→4、`KB_BUILDER_VERSION` 4。
- `semantic.js status` 的 "过期" 判定：`semantic.sqlite` 的 `sourceHash`（嵌入行集合指纹）≠ 当前 `read_clauses()` 指纹 → `stale:true`；旧版无指纹的索引视为过期。
- `embed.py` 的 `model` 标签按模型目录名记录（换模型不冒充 e5-small）。
- 删除 `.tmp-research/` 探针与评估用的 `multilingual-e5-base` 模型目录（默认只用 e5-small）。

## 2026-12-17 修复：长文档开启双语后「一直不显示」（翻译任务调度 + 列对齐）

**用户报告**：开启双语模式，对上千页的大文件右栏一直不显示译文；怀疑开启后会一次性翻译全文，希望只翻当前页并缓存后两页。

**结论：不是开启双语就翻全文**。客户端一直只请求 `currentPage-1 .. currentPage+2`（4 页）的窗口。实测（内嵌 Host + 假 LLM，IB 1981 页，独立副本缓存）查出两个会让人以为"整本在翻 / 一直不显示"的真实缺陷，都已修：

1. **整本任务独占队列，窗口请求被静默忽略**（Host：`translate.js`）。旧 `startJob` 对同一文档只有一个 `jobs[cacheDir|lang]`，正在跑就直接 `return existing`——不管新请求的 `blocks` 是什么。点过「全书翻译」（IB = **32,279 块**）后，整本任务从第 1 页按序翻译；此时右栏请求第 900 页窗口，Host 返回的仍是整本任务，窗口块**根本没进队列**。复现实测：整本任务在 `621/32279` 时，页 900 的 62 块始终 `missing=62`、`got=0`；照真实模型速度要等到整本队列走到页 900。另外整本 `ensure()` 一次对 32k 块做同步量级准备工作，期间轮询 `GET /api/translate/blocks` 实测要 **7,841 ms**。
2. **开启双语时两栏没有重新锚定**（Client：`reader.js`）。`bilingual` 切换会改变 `sheetWidth`（两栏各占约一半宽）：左栏页高骤变但 `scrollTop` 原样保留（第 900 页附近会跳到约 1,800 页的位置）；右栏则是新挂载、`scrollTop=0`，显示的是第 1 页——而翻译窗口只覆盖当前页 ±1/+2，第 1 页的 `blocksByPage` 为空 → 右栏顶部就是空白页。对短文档（停在前几页）不明显，对长文档就像"什么都没出来"。`syncColumns` 只在左栏滚动事件里触发，开启双语本身不触发。

**修法**

- Host 调度（`src/host/translate.js`）：
  - `startJob({ mode })`：`window`（默认，可见窗口）与 `full`（全书，后台）。
  - **窗口优先**：`full` 运行中来了 `window` 请求 → `parkBackground()`：标记 `paused` 并 abort 正在跑的那一块（`chunkAbort`，每块 ≤ 3 页 / ≤ 90 块，见 `chunkBlocksByPage`）；窗口任务立刻拿到前台槽位；窗口 `ensure` 结束的 `finally` 里 `resumeBackground()` 唤醒整本任务从被中断的那一块继续（已落盘的块走缓存，不重复付费）。
  - 新窗口赶旧窗口：`covers(blocks)` 判断同窗口直接复用；否则 abort 旧窗口任务并开始新窗口（旧任务 `state:'aborted'`，其 `finally` 不会误唤醒整本任务）。
  - 窗口运行期间点「全书翻译」：整本任务以 `paused` 状态挂到 `backgroundJobs`，窗口结束后自动接管前台。
  - `stop()` 同时停止前台与后台（含被 park 的整本任务）；`statusOf()` 增加 `mode`（`window`/`full`），进度按实际落盘块数计。
  - `routes.js`：`POST /api/translate/start` 透传 `mode`；「全书翻译」按钮发 `mode:'full'`。
- Client：
  - `hooks.js`：窗口有缺失块时**无论当前是否有任务在跑**都请求 `/api/translate/start`（由 Host 决定复用/抢占/park），不再等 `status !== 'running'`；启动被 Host 拒绝时显示原因而不是永远"待翻译…"。
  - `reader.js`：新增 `toggleBilingual()`（工具栏按钮与快捷键 `b` 都走它）——切换前用 `leftAnchor` 记住 `{page, fraction}`，`useLayoutEffect` 在新 `sheetWidth` 下恢复左栏 `scrollTop`、更新 `currentPage`，并在开启时 `syncColumns('left')` 把右栏对齐到同一页；失败状态在工具栏显示 `翻译失败：<原因>`。
- 语义不变：窗口仍是 **当前页前一页 .. 当前页后两页**（4 页；后两页即预取缓存，向前翻也有 1 页余量）。向右/下翻页到窗口边缘时窗口自动平移并补译缺失页；已译页直接从缓存出。**没有自动整本翻译**；「全书翻译」仍是显式按钮，现在退到后台并让位于当前窗口。

**验证（内嵌 Host + 可控延迟假 LLM，IB 文档缓存副本，未污染真实缓存）**

- 修复前（整本任务在跑）：整本 32,279 块；`GET blocks`（页 900）**7,841 ms**；窗口 start 返回 `job total=32279`，6 秒内页 900 始终 `got=0 missing=62`。
- 修复后：整本任务启动 2.5s 后 `GET blocks` 页 900 = **12 ms**；窗口 start 返回 `mode=window total=62`；**~1.6s 内 62 块全部译出**（假 LLM 每批 1.5s），此时整本仍在 `37/32279`；窗口结束后整本自动恢复（`mode=full`，done 37→111 继续增长）；再请求页 1200 窗口同样 ~1.6s 完成。
- 自动化：新增 `tests/translation-jobs.test.mjs`（**37 项**）——分块规则（≤3 页/≤90 块/顺序/全覆盖/分块数）；窗口基本流程与缓存复用；整本运行中窗口在 1.5s 内完成且整本仍 `running`（park 而非丢失）；窗口结束后整本回到前台并全部译完；整本总调用数 ≤ 12（30 页 + 1 窗口，未重复付费）；新窗口抢占旧窗口（旧标记 `aborted`、被 abort 的 LLM 调用确实取消）；窗口运行中启动整本会等窗口先完成；park 状态下 `stop()` 两个都停。
- 全套：**549 通过 / 4 跳过 + 57 Python 全过**（19 套）。`tests/local-host.mjs` 新增 `PR_LOCAL_HOST_FAKE_LLM=1`（+ `..._DELAY_MS`）供此类调度/慢模型模拟；假 LLM 遵守 `request.signal`。

**未验证/边界**：GUI 目视未做（桌面端需登录 token，本轮仍不可达）；列对齐逻辑只经代码推演与构建通过，未在浏览器里目测。整本任务被 park 时当前批次的半成品不落盘，恢复后会重译该批（最多一批浪费）。快速连续滚动会连续抢占/启动窗口任务，每次只丢失在途批次。真实模型的每批耗时（数秒~数十秒）决定窗口首屏时间：当前页所在批完成即显示（逐批落盘 + 900ms 轮询），不是等整窗完成才显示。

## 2026-12-18 修复：展开/隐藏侧栏时浏览页面跳变

**用户报告**：展开和隐藏侧边栏时，正在浏览的页面会跳变。

**根因**：阅读栏的页高由 `sheetWidth` 决定（`pageHeight(i) = round(sheetWidth × 高/宽) + PAGE_GAP`，`sheetWidth` 由 `paneWidth` 计算）。展开/隐藏侧栏会改变版心宽度 `paneWidth` → 所有页的高度同比缩放，但浏览器保留旧的像素 `scrollTop`，于是同一个像素偏移落到了另一页；`currentPage` 又从新的像素位置反推，页码读数跟着跳。实测模型（IB 1981 页、[612,792]）：侧栏开时版心 668px、侧栏关时 1068px，停在第 900 页 40% 处——
- 隐藏侧栏（版心变宽、页变高）：原像素偏移现在只到 **第 566 页**；
- 展开侧栏（版心变窄、页变矮）：原像素偏移现在落到 **第 1432 页**。

此前只有「切换双语」有一次性补丁（`pendingAnchor`，且只锚定 sheetWidth 变化的那一次）；侧栏开合、窗口/面板拖拽缩放、缩放按钮、适宽切换都没有锚定。

**修法（通用逻辑锚点）**

- `src/client/utils.js` 新增纯函数：
  - `scrollAnchor(pageOffsets, scrollTop) -> { page, fraction }`：二分查找视口顶端所在页，并给出在该页高度中的比例（页高含页间隙，比例对宽度缩放稳定）。
  - `anchorScrollTop(pageOffsets, anchor) -> scrollTop`：反函数，把逻辑锚点映射回任意版心宽度下的像素偏移；对页码/比例越界做钳制，空几何/缺锚点安全返回 0。
- `src/client/reader.js`：
  - `anchorRef`：在 `onScroll` 里每次都用 `scrollAnchor(pageOffsets, node.scrollTop)` 更新；`leftAnchor` 与当前页读数统一用同一套二分逻辑（不再用线性累加，两者语义一致）。
  - `appliedWidthRef` + `useLayoutEffect([bilingual, sheetWidth, ready, doc.docId, …])`：每当 `sheetWidth` 变化（**不论原因**：侧栏开合、`ResizeObserver` 报 pane 宽度变化、缩放、适宽、双语切换），在浏览器绘制前用 `anchorScrollTop` 重算 `left.scrollTop` 并 `setCurrentPage(anchor.page)`；双语开启时顺带 `syncColumns('left')` 让右栏对齐同一页。事件处理无需再逐个打补丁。
  - `toggleBilingual` 简化为切换状态（锚定交给上述通用机制）；`pendingAnchor` 删除。
  - `SCROLL_MEMORY` 改为保存逻辑锚点 `{ page, fraction }` 而非像素；恢复等待首次真实测量（`paneWidth > 0`）——以前首帧 `paneWidth=0` 时按 120px 最小宽度排版，保存的像素偏移会被浏览器钳制，宽度到位后也会跳页。文档切换时先把复用 scroller 的 `scrollTop` 归零再恢复本文档锚点。
- 效果：隐藏/展开侧栏、拖拽窗口或侧栏宽度、点缩放/适宽、切双语——页内位置（第几页、页内约百分之几处）保持不变，页码读数不跳。

**验证**

- `tests/utils.test.mjs` 新增 **24 项**「reading anchor survives re-layout」：前缀和几何、页顶/页内/临界一像素/末页/越界锚定、往返恒等、混合页尺寸（含横向页比例）、空输入、不变量；其中直接复现用户场景：页 900@0.4 → 变宽后裸像素读作 566 页、变窄后读作 1432 页（旧的 bug），用锚点重算后两种宽度都仍是 **第 900 页、fraction 0.4**。
- `tests/bundle.test.mjs` 新增 3 项：构建产物含 `scrollAnchor`/`anchorScrollTop`、`appliedWidthRef` 且旧 `pendingAnchor` 已移除、`toggleBilingual` 在包内。
- 全套：**576 通过 / 4 跳过 + 57 Python 全过**（19 套）。`client.js` 已重建（~0.19 MB），插件已热重载。
- **未目视**：桌面端端口仍需登录 token，没能用浏览器实际点侧栏确认；逻辑由纯函数单测 + 构建标记 + TDZ/hook 顺序测试覆盖。若在真实界面仍有细微跳动，请告诉我侧栏状态（大纲/标注/知识库等哪一项）和是否开着双语，便于进一步定位。

## 已知问题 / 下一步

- **P0（2026-12-14）、P1（2026-12-15）与 P2-11/12（2026-12-17）均已落地**；**P2-13 双语 PDF 导出经用户 2026-12-17 决定不做**，P2-14 OCR/TTS/EPUB/云同步也不做。竞品清单已结项。
- 双语翻译：窗口 = 当前页 ±1/+2 页；整本翻译是显式按钮、后台运行、遇到窗口请求会让位（park/resume）。**真实 Host + 真实模型下的长文档双语首屏未目视验证**（仅内嵌 Host + 假 LLM 调度模拟 + 自动化测试）；若后续仍遇到"不显示"，先看工具栏状态：`done/total`（正在译）、`失败 N`（部分批失败）、`翻译失败：…`（启动被拒）或 `记忆复用 N`。
- 阅读位置锚定：逻辑锚点保证版心宽度变化（侧栏开合/窗口缩放/缩放/双语）时停留在同一页同一位置；**未在真实桌面 UI 里目视验收**（桌面端口需登录 token）。跨文档切换按 `docId` 记忆逻辑锚点（仅内存，重启后回到顶部）；页内位置以「整页渲染高度（含页间隙）」为比例，极端缩放下会有 1px 级舍入。
- 语义索引是**可选 BYO 模型**：模型文件（`tokenizer.json` + `onnx/model_quantized.onnx`，e5-small 共约 129MB）不随插件分发，需要放到 `~/.dsh/protocol-reader/models/multilingual-e5-small/`（或配置 `embedModelDir`）；没有模型时面板显示"未检测到本地嵌入模型"，hybrid 自动退回关键词。`onnxruntime`/`tokenizers`/`numpy` 是新增的 Python 依赖（`pip install onnxruntime tokenizers numpy`）。
- 语义召回质量：e5-small 对**英文改写**较好，**中文→英文**技术条款是"相关但非精确"，前 5 常含周边条款；它负责把候选带进上下文，不是答案本身。单次新查询编码 ~1.5s；建 6005 条索引约 5–7 分钟（同步 HTTP 请求，期间 KB 面板 busy）。
- 向量在应用层算余弦（非 sqlite-vec），6005×384 暴力扫描 ~10ms；如果换成更大的语料（5 万+ 条）需要 ANN 或降维。
- 模糊 TM 是**保守**的：只有 **a/an/the** 三个冠词可在同一位置互换，其他任何差异（含 that/which、比较符 `<`/`>`、正负号、`%`、运算符、数字）都重译——比传统 CAT 的 75% 模糊匹配严格得多（有意为之，规范文本里 shall→shall not 的 Dice 是 0.944）。2026-12-18 修复：旧分词只保留 `[a-z0-9]`，导致 `< 5` 与 `> 5`、`-1` 与 `+1`、`10` 与 `10%` 被当成相同文本复用译文；现在符号/运算符各自成 token，guard 要求逐位相同（冠词归一为占位符），`that` 也不再视为可互换。旧 TM 行（无 `source`）只参与精确匹配，重译一次后自动进入模糊池。没有人工审核/标记"此模糊命中可接受"的入口。
- **升级迁移说明（2026-12-18）**：① 旧 `doc.json` 缺 `mtimeMs` 的 **DOCX** 缓存首次打开会自动重建一次（清掉旧分页器产生的重复页模型）；旧 PDF 缓存继续有效（IB 无需重建）。② 旧 `semantic.sqlite` 没有 `modelStamp`，会被判 `stale` 并退回关键词检索，需要重新执行 `protocol_kb op "embed"`（或 KB 面板「构建语义索引」）一次（IB 约 5 分钟）。③ 文档重建后旧 `img/` 与 `search/words.txt` 自动失效，无需手动清缓存；用户数据（标注、术语、翻译缓存）不受影响。
- 表格单元格是**基于词框几何的启发式**：合并单元格/跨页续表（如 IB Table 28/33）可能没有矩阵或少行；644/655 张 IB 表有矩阵，11 张空表是图内文字/列表页等非真实表。DOCX 的表格目前不保证抽出（来自自带排版引擎的页模型，未专门验证）。`table:true` 的表格区域识别同样可能漏掉没有规范标题的续表（IB 实测仍有少量属性表行以 `reference` 出现在 FTS 里；语义索引用窄规则另外滤掉了短属性表行/图表残留，但 bullets 等仍可能存在）。
- 测试：DSH 桌面端现在要求登录 token，`PROTOCOL_READER_HOST` 默认的 61078 已不可达 → `node tests/run.mjs` 会自动启动内嵌 Host（`tests/local-host.mjs`，临时 KB/TM 目录）；该模式下 4 项需要真实 LLM 的测试（划选翻译、块翻译、explain）报 SKIP，**真实模型翻译路径需在真实 Host 可达时验证**。要测真实 Host 请把 `PROTOCOL_READER_HOST` 设为带 `/protocol-reader` 后缀的可达地址。
- 自动术语候选仍有少量噪声（高频普通词如 `Send`、`IP`；只按出现次数排序），需要人审；候选上限 120。
- 术语表目前只覆盖「英文 → 中文」一个方向，且只对简体中文翻译生效。
- 浏览器渲染目前只覆盖 PDF；DOCX 仍依赖 Host 排版引擎。
- DOCX 无「页眉页脚」概念，不存在页眉剔除；表格按行作为块参与翻译与锚定。
- 知识库的 `sections` 层级直接沿用 PDF 书签；没有书签的文档会退化为标题启发式，层级可能偏平。
- `clauses.jsonl` 的 `section` 字段在部分文档上是 `sN` 形式的合成 id（该书签无编号时），不影响页码。
- 词层复制到剪贴板时词间可能缺空格；已在选中时用词索引重建带空格文本，但原生 Ctrl+C 仍走浏览器默认行为。
- 扫描件（无文本层）只显示页图，信息面板提示 `文本层 无`。
- 单页冷渲染已从 729 ms 降到 74–92 ms（常驻渲染进程，见 P11-1）。2x 屏（198 dpi）为 130 ms，瓶颈已从进程启动变成 PNG 编码本身。
- **仍未修**（见 `docs/AUDIT.md` 的「体验缺陷」与「代码卫生」两组，按审计建议的优先级排）：
  - 浏览器模式（pdf.js）搜索仍是全量顺序扫描，没有进度条；但 2026-12-18 起新查询/清空/Esc/关闭面板会中止在途扫描（`AbortController` + 运行序号），结果不再回写旧搜索；
  - 双语右栏按页独立滚动时不会再被翻译轮询强行拉回左栏锚点；但窗口外页面仍是占位，双语栏的「自由滚动」并非跨窗口精确定位；
  - 双语窗口固定为当前页 ±1/+2 页（未做成可调设置；整本翻译已支持让位于窗口）；
  - `protocol_explain` 的术语仍全部来自模型输出，没和术语库对齐；
  - `styles.js` 里还有若干没人引用的样式项（`S.btn`/`S.btnActive` 已由 `.pr-btn` 取代）。
- 插件重载：`plugin_manager set_bundle false/true`，两半边都热生效，不需要重启 DSH（已多次实测）。
- 双语栏按「当前阅读位置 -1..+2 页」窗口按需翻译并缓存（后续两页自动预取）；「全书翻译」是后台任务，遇到可见窗口请求会让位（park/resume），窗口跑完自动继续，见「2026-12-17 修复：长文档开启双语后一直不显示」。
- `protocol_doc` 的 `section` op 目前用 outline + 页首块；对没有书签的文档会退化到「标题启发式」的结果，精度低于有书签时。
- 测试需要用 `PROTOCOL_READER_HOST=http://127.0.0.1:<port>/protocol-reader`（带 `/protocol-reader` 后缀）；默认值写死 61078，DSH 换端口后不设会 6 项失败或整套 skip。

## 2026-12-18 第二轮全面 review：隐藏 bug 修复（Host 8 项 + Client 8 项 + 低优先级项）

只读审查由两个独立 reviewer 完成（Host：`index.js`/`src/host/*`/`py/*`；Client：`src/client/**`/`api.js`），随后逐项修复并补回归测试。**没有改动用户数据**；`client.js`/`client.pdfjs.js` 已重建。

### Host / Python

| # | 问题（修复前） | 修复 | 回归测试 |
|---|---|---|---|
| H1 高 | **多页 DOCX 把每个块复制到每一页**：`py/docxmodel.py` 的 `page_blocks` 只在循环外创建一次，`flush_page()` 不重置，所有页共享同一个累积列表；9 页文档每页都含 79 段、共 695 块 | `flush_page()` 里 `nonlocal ... page_blocks; page_blocks = []`，每页拥有独立块列表 | `tests/kb.test.py` 新增 `docx_pagination_unit`（60 段→4 页、每段恰好一次、块 id 唯一、词区间在本页内、统计一致） |
| H2 高 | **模糊 TM 把相反比较符/符号/单位当成同一句**：`fuzzyTokens` 只保留 `[a-z0-9]`，`< 5` 与 `> 5`、`-1` 与 `+1`、`10` 与 `10%` 的 token 完全相同（Dice=1、guard 通过），直接复用旧译文且不再调用模型；`that` 作为指示代词时换成 `the` 也被放行 | `fuzzyTokens` 保留比较符/运算符/符号（`< > ≤ ≥ = ≠ ± + % × ÷ * / ^ ~ & | ! -` 等）为独立 token；单词保留内部 `._/-`（`9.6.1.5`、`P_Key` 不断开）；`TM_FUZZY_EQUIVALENT` 只允许 a/an/the 同位互换；`fuzzyGuard` 改为等长逐位比较（占位符归一） | `tests/translation-memory.test.mjs` 新增 14 项负例/正例（`<`/`>`、`<=`/`>=`、`-1`/`+1`、`10`/`10%`、`*`/`+`、that/the、插入冠词、小数与标识符） |
| H3 中 | **窗口任务运行期间再次点「全书翻译」会把已挂起的整本任务顶掉**：旧整本任务停在 `await job.wake` 永远 `running`，既不在 `jobs` 也不在 `backgroundJobs`，`stop()` 也停不了；另 `startWindowJob` 同步抛错（如未配置模型）时整本任务停在 parked 且占着前台 | `startJob` 的 full 分支先查 `backgroundJobs`：已有 running 整本任务就复用（必要时重新接管前台），不再 `set` 覆盖；窗口分支在 `startWindowJob` 抛错时 `resumeBackground` 归还前台 | `tests/translation-jobs.test.mjs` 新增「第二次整本请求复用被挂起的任务」「窗口创建失败归还前台」两组 |
| H4 高 | **终态构建记录永久缓存**：`buildFor()` 命中任何已有记录直接返回——文档修改后不重建、失败后永不重试；`open()` 仅比 `bytes`，同大小替换也接受旧模型 | `buildFor()` 只复用 `state==='building'` 的记录，done/failed 结束时从 `this.builds` 删除；`open()` 同时校验 `bytes` 与 `mtimeMs`（`docmodel.py`/`docxmodel.py` 在 `doc.json` 写入 `mtimeMs`）；重建一律 `--force`；缺 `mtimeMs` 的旧 DOCX 缓存首次打开自动重建一次（旧 PDF 缓存保留） | 新文件 `tests/doc-cache.test.mjs`（追加修改后重新构建并得到新 sha、记录不残留、旧 DOCX 缓存迁移） |
| H5 中 | **重建后仍返回旧页图与旧搜索索引**：`img/` PNG 只按 page+dpi 命名且 python 渲染器拒绝覆盖；`search/words.txt` 无文档戳；重建不清理派生目录；常驻渲染进程仍持有旧文件句柄 | 重建开始时清空 `pages/ pages_clean/ pages_raw/ img/ search/`、清内存 `wordTexts`/`refIndexes`/`renderScripts`，并 `renderPool.drop(cacheDir)` 停掉旧渲染进程；渲染脚本带 `--force`（保留用户数据：标注、术语、翻译缓存不动） | `tests/doc-cache.test.mjs`（重建后旧 PNG 不存在、新图生成、词索引清空、搜索仍命中） |
| H6 中 | **「重试术语未命中」被运行中的覆盖窗口任务吞掉**，且旧任务结束后的 `backfill`/`remembered` 会把旧译文写回 TM | 重试路由调用 `startJob({..., retry:true})`：`retry` 请求不复用正在运行的覆盖任务（旧窗口被 abort，新任务只翻被失效的块）；`invalidate` 递增 `tmEpoch`，`ensure` 仅在 epoch 未变时写 TM；worker 在 `translateBatch` 返回后若已 abort 则不再 `persist` | `tests/translation-jobs.test.mjs` 新增「显式重试不被运行中窗口吞掉」组（旧任务 aborted、新任务单独调用模型、缓存为新译文、普通窗口请求仍复用） |
| H7 中 | **语义索引不校验嵌入模型**（换同维 384 模型仍 `fresh`，用 B 模型查询 A 向量）；`source_hash` 只哈希 `blockId:长度`，等长改写（shall→must）不失效 | `embed.py` 新增 `model_stamp()`（模型目录名 + tokenizer/ONNX 大小与 mtime）写入索引 `modelStamp`；`status(kbDir, model_dir)` 返回 `sourceChanged`/`modelChanged`，两者任一为真 `stale:true`；`source_hash` 改为全量 `blockId+quote` 哈希；JS 侧 `runStatus` 传 `--model <modelDir>`，hint 区分「模型变了」/「KB 重建了」 | `tests/kb.test.py` 新增 `semantic_fingerprint_unit`（8 项：等长改写、换同维模型、同名模型文件被替换、无戳旧索引、匹配时 fresh） |
| H8 低 | **渲染队列一次请求 >24 页时丢页**：`flushRenderQueue` 只取前 24 页却清空整个 `pending` 并把所有 waiter 用不完整的 map 解决，第 25+ 页 `pageImage` 抛 "render produced no image" | 重写队列：每批最多 24 页，未处理页留在 `pending` 自动调度下一批；每个 waiter 累积自己的 `images` 并在全部就绪后 resolve；失败只 reject 涉及该批的 waiter | `tests/doc-cache.test.mjs`（30 页文档一次请求 30 页全有图；30 个并发单页请求全部成功） |
| H-低 | 划选翻译把目标语言硬编码为简体中文（`lang=ja` 仍回中文并存入 ja TM）；KB 删除用 `startsWith(root)` 无分隔符会误删同前缀兄弟目录；术语文件被清空后重启会重新种子 | 新增 `languageNameOf(lang)` 驱动 `translateText` 与整本 `langName`（ja/zh-TW/ko/en/de/fr/es/ru）；`remove()` 用 `resolve` + `root + sep` 严格判断；`TermsService.load` 仅在术语文件**不存在**时从 KB 种子，空文件视为用户主动清空 | `tests/translation-memory.test.mjs` 新增「划选翻译遵守目标语言」组 |
| H-低 | 导出笔记时重命名失败回退写入成功后仍报 `write-failed` 且残留 `.tmp-*` | 回退成功按成功返回，临时文件总是清理，仅两者皆失败时报原错 | — |

### Client

| # | 问题（修复前） | 修复 | 回归/验证 |
|---|---|---|---|
| C1 高 | **`useDoc` 就绪状态丢掉 `docId`**：`doc.docId` 永远 `undefined` → 阅读位置恢复从不触发（关闭重开回到第 1 页）、切文档不重置锚点、模型钉住（PINNED_MODELS）从未生效、批注上传 `docId: undefined`、页模型缓存 key 为 `host:undefined:page` | ready `setState` 补上 `docId: source.docId`、`kind: source.kind` | 真实链路验证受 GUI 限制；`client.js` 已重建；bundle 标记测试通过 |
| C2 高 | **浏览器渲染 `data-w` 用过滤前序号**：`buildBlocks` 去掉页眉页脚/侧边行号后 `keptWords` 未重编号，选中/高亮 `words.slice(from,to+1)` 整体错位（实测 fixture 第 9 页 122 词保留 116 个，全部 116 个索引不符） | `buildBlocks` 末尾将 `keptWords` 按数组下标重编号 `w.i = idx`（Host 侧模型本就是连续下标） | `tests/geometry.test.mjs` 新增 3 项：每个 kept word `i === index`、首尾为 0..n-1、保留词顺序覆盖块文本 |
| C3 高 | **搜索面板无过期响应保护/取消**：慢的旧搜索最后返回会覆盖新结果；清空/Esc/收起面板后仍会 `publish` 并 `onJump` 把阅读器跳到旧命中 | `run` 每次递增 `runToken`、abort 上一个请求并传 `AbortSignal`（Host `api.get` 与浏览器逐页扫描都检查）；`await` 后若 token 过期/已中止则丢弃；清空、Esc、卸载都取消；浏览器模式 `search` 新增 signal 参数 | `client.js` 重建；现有 bundle/语法测试通过 |
| C4 中高 | **双语右栏只在宽度变化时同步一次**：`blocksByPage`/译文到达后页面变高，右栏停在旧偏移，显示上一页译文尾部 | 新增 layout effect：`blocksByPage`/`translations`/`textScale`/`sheetWidth` 变化时重新 `syncColumns('left')`；用 `scrollOwnerRef` + 程序化滚动时间戳识别用户是否在独立滚动右栏——若用户在滚右栏则不强行拉回，回左栏滚动后恢复联动 | `client.js` 重建；未目视 |
| C5 中 | **跨页选中生成错位高亮**：`toWord` 取最后一页的词号却用于第一页的词列表切片，被 clamp 成 1 个词或错误范围 | `captureSelection`/`readSelectedRange` 的 `toWord` 只取**第一页**最后一个选中 span；高亮/引文/矩形都落在起始页的连续词区间 | `client.js` 重建；未目视 |
| C6 中 | **异步结果覆盖新选区**：划选翻译命中缓存时提前 return 未 abort 旧请求（旧结果后到覆盖 B 的译文）；解释流无取消/无 run id，两次解释的 delta 混流，离开面板仍写入 | 划选翻译先 abort 旧 controller 再查缓存，所有 setState 前校验 `selectionAbort.current === controller`；解释新增 `AbortController` + `explainRun` 序号，每次运行/卸载都 abort 并丢弃过期事件，`postStream` 接收 signal | `client.js` 重建；现有测试通过 |
| C7 中 | **KB 重建期间面板不进入/不刷新 building**：Host `statusOfAddress` 先返回旧记录 `ready`；客户端轮询只在 tick 读到 building 时才续约，导致重建后 stats/kbId/semantic 永不刷新、语义按钮用旧 kbId 报 unknown | Host `statusOfAddress` 优先返回运行中任务 `building`（可带 `previousKbId`）；客户端轮询改为 `useEffect([status, reload])` 只要 `status==='building'` 就 1.2s 后重查；building 时清空旧 `semantic` | 现有 KB 测试通过；未目视 |
| C8 中 | **`useTranslations` 一次轮询异常就永久停轮询**；启动 POST 抛错被 `.catch(()=>undefined)` 吞掉，`started` 已置真导致无错误无重试 | 轮询异常最多重试 3 次（退避 0.8/1.6/2.4s）再显示 failed；仅在 `accepted.ok === true` 后视为已启动，POST 抛错/非 ok 均 `fail()` 展示错误；保留已取到的译文 | 现有翻译测试通过；未目视 |
| C-低 | 浏览器模式 `models`/`pageCache` 无界增长（2000 页搜索缓存全部页模型、`pageSizes` 缓存全部页代理）；失败的页模型 promise 永留 `pending` | `BrowserPdf` 内置有界 LRU（页代理 24、页模型 60），`destroy()` 清空；失败时从 `pending` 移除允许重试 | `tests/geometry.test.mjs` 通过 |
| C-低 | 批注评论保存失败被吞且编辑器关闭，草稿丢失 | `saveNoteComment` 校验 `reply.ok` 并在失败时抛错；`sheet.js` 的 `commit` 捕获后保留编辑器与草稿；侧栏保存按钮 `.catch` 防未处理拒绝 | `client.js` 重建 |
| C-低 | 语义索引在 KB 面板卸载后可重复触发并发构建；重建/删除按钮在 embed 期间未禁用 | 客户端 embed 期间禁用「重建」「建库」「删除」；Host `SemanticIndex.build` 按 `kbDir` 合并并发请求；`KbService.embed` 拒绝 KB 重建中的目标；`KbService.remove` 在 embedding 期间拒绝删除（`reason:'embedding'`） | 现有语义测试通过 |

### 测试结果（修复后）

- `node tests/run.mjs`：**635 通过 / 4 跳过**（4 项需真实 LLM），20 套；`client.js`/`client.pdfjs.js` 已重建。
- `python tests/kb.test.py`：**72/72 通过**（含新增 DOCX 分页 7 项、语义指纹 8 项）。
- **未目视**：DSH 桌面端仍需登录 token，界面改动（滚动同步、搜索取消、批注草稿保留、KB 重建轮询）未在真实浏览器点击验证；均有代码审查与构建/单测支撑，建议刷新页面后实测一轮。
- 工作区改动**尚未提交/推送**到 GitHub，等确认后再提交。

