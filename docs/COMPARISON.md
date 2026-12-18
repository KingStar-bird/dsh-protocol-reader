# 竞品对比与优化建议（2026-12-14）

> 方法：三名独立研究员并行检索 GitHub API + raw README/源码，覆盖 **PDF 阅读器**、**翻译/术语/CAT**、**AI 问答/RAG/文档解析** 三条赛道；关键结论回到本机**实测复核**，其中三条纠正了研究员的判断（见 §7）。
>
> 我们自己的基线数据全部取自真实运行环境（IB Vol1，1981 页）。
>
> **落地状态（2026-12-17 收口）：P0 五项（2026-12-14）+ P1 五项（2026-12-15）+ P2-11/12（2026-12-17）已实现并实测通过**，详见 `docs/PROGRESS.md` 的「P0 优化」「P1 优化」「P2 优化」三节。**P2-13 双语 PDF 导出与 P2-14 OCR/TTS/EPUB/云同步明确不做**（用户决定）；本清单已全部结项。

## 1. 一句话定位

**在「协议/标准原文精读」这个垂直方向上，几乎没有对手；放到通用 PDF 阅读器赛道，属于第二梯队靠前。**

真正的差异化只有一层，而且只有我们在做：**页锚 + 规范语义解析**。竞品的 AI 能力普遍停留在摘要、问答、翻译三个层次，没有一家把「shall/should/may 的义务强度、责任主体、前置条件、交叉引用、歧义点」做成结构化字段。

## 2. 我们的能力现状（实测数据）

| 维度 | 现状 |
|---|---|
| 阅读 | PyMuPDF 建页模型（words + blocks + 归一化矩形）；自研 DOCX 排版引擎；pdf.js 兜底 |
| 索引 | 1981 页 → 2246 节 / 7353 条款段 / 319 图 / 646 表 / 260 术语；建库 **37 秒，零 LLM** |
| 检索 | SQLite FTS5 双表（`pages_fts` 1981 行、`clauses_fts` 7353 行）+ 客户端正则/大小写/全字 |
| 双语 | 右栏译文纸面，同尺寸同字号同段落位置，双向滚动同步；±2 页窗口 + 全书翻译 |
| 标注 | 引用文本 + 词区间 + 归一化矩形三重锚点；缩放/重开不漂 |
| 术语 | 建库自动带入 → AI 候选 → 批量确认 → **全篇强制统一**；指纹入缓存键 |
| 性能 | 常驻渲染进程，冷页 p50 **74ms**（110dpi），基线 729ms |
| Agent | 5 个工具（doc/explain/annotations/kb/terms） |
| 测试 | 205 项自动化断言 |

## 3. 竞品地图

### A. PDF / 技术文档阅读器

| 项目 | 星 | 语言/许可 | 定位 |
|---|---|---|---|
| pdf.js / MuPDF | 54.3k / 3.1k | JS Apache / C AGPL | 渲染引擎底座 |
| Koodo Reader | 29.2k | JS AGPL | 多端电子书库，10+ 云盘、50+ 插件 |
| Readest | 27.3k | TS AGPL | EPUB/MOBI/AZW3/FB2/CBZ + TTS + 跨端同步 |
| calibre | 26.7k | Py GPL | 电子书管理与转换 |
| SumatraPDF | 18.2k | C GPL | 极致轻量快速 |
| Zotero | 16.2k | JS | 文献管理：注释→笔记→引文 |
| **Sioyek** | 10.1k | C GPL | **面向教材/论文：Smart Jump、Portal** |
| Okular | 1.6k（镜像） | C++ | KDE 通用查看器，原生 PDF 注释 |
| **NeoRead** | 893 | TS | 本地优先 EPUB/PDF，双语对照 + 本地 OCR + 公式转 LaTeX + 可溯源 AI |
| PDFSandwich | 5 | Py AGPL | Windows 中英对照，**注释写回真 PDF**，Zotero 联动 |
| inleaf-reader | 11 | JS Apache | VS Code 内读 PDF，批注导出 notes.md/json |
| DeepRead / 译读 / Paper-Loom | 12 / 3 / 3 | — | 提问锚定选区、逐句对照 |

> `polar-bookshelf` 仓库已 404；`immersive-translate` 已闭源（README 明言不含源码，旧开源版 2023-01 归档），**无借鉴价值**。

### B. 翻译 / 术语 / CAT

| 项目 | 星 | 语言/许可 | 定位 |
|---|---|---|---|
| PDFMathTranslate (PDF2ZH) | 39.0k | Py AGPL | 保排版双语 PDF 成品 |
| zotero-pdf-translate | 12.4k | TS AGPL | Zotero 划词/句级翻译，20+ 服务 |
| LibreTranslate / argos | 18.0k / 6.7k | Py AGPL / MIT | 离线 MT 引擎 |
| OmegaT | — | Java GPL | **CAT 标杆：TMX 翻译记忆 + 术语** |
| Weblate | 6.2k | Py GPL | **术语表 + 译文质量检查** |
| translate/translate (Toolkit) | 991 | Py GPL | pretranslate 模糊匹配、poterminology 抽词 |
| BabelDOC | — | Py | PDF2ZH 2.0 内核，**自动抽术语 + 段级注入** |
| MateCat | 521 | PHP LGPL | 专业 CAT，TM + MT 后编辑 |

### C. AI 问答 / RAG / 解析

| 项目 | 星 | 语言/许可 | 定位 |
|---|---|---|---|
| ragflow | 95.5k | Go Apache | RAG 引擎，DeepDoc 版面+OCR+表格 |
| MinerU | 85.2k | Py Apache+附加 | PDF→MD/JSON，公式、跨页表、结构化表格 |
| docling (IBM) | 71.9k | Py MIT | 统一文档模型，HybridChunker |
| anything-llm | 69.2k | JS MIT | 本地优先文档聊天 |
| khoj | 38.4k | Py AGPL | 个人第二大脑 |
| marker | 41.3k | Py Apache | PDF→MD/JSON/chunks |
| unstructured | 15.9k | Py Apache | 文档 ETL |
| **paper-qa** | 9.8k | Py Apache | **科学文献 RAG，引用溯源最讲究** |
| table-transformer | 2.9k | Py MIT | 表格检测+结构识别（2024-06 后未更） |
| sqlite-vec | 8.3k | C Apache | SQLite 向量扩展（pre-v1） |

## 4. 我们明显更强的地方

1. **规范语义解析**：义务强度、责任主体、前置条件、交叉引用、歧义点——横向无一家在做。
2. **条款号即寻址单位**：竞品的 chunk 是软切分产物，页码是解析副产物；我们的 `clause_id` 是文档自己定义的唯一键，可机械校验存在性。这是协议文档的先天优势。
3. **建库零 LLM 零模型**：37s / 1981 页，可审计、无幻觉污染知识库。paper-qa 建索引要 embedding + 多轮 LLM，MinerU/marker 要模型权重甚至 GPU。
4. **术语有「确认态」这一公民身份**：确认/强制语义 + 指纹入缓存键。竞品多是传 glossaryId 或 prompt 附加。
5. **页锚回跳是产品契约**，用户高亮作为意图信号被 Agent 消费——论文向项目没有。
6. **千页级性能**：常驻进程 74ms 冷页；竞品普遍依赖 pdf.js/Electron 方案。

## 5. 我们明显更弱的地方

| 短板 | 证据 | 现状（2026-12-15） |
|---|---|---|
| **表格只有标题和页码** | `tables.tsv` 只存 `number/title/page`，**无单元格数据**。而标准里最常被问的就是限值表、参数表 | ✅ **已补**：`tables.tsv` 增加 `rows/cols/cells/notes`，IB 实测 **644/655 张表**有单元格矩阵（42 条脚注）；`protocol_kb query kind=tables cells:true` 可读（P1-6） |
| **无答案侧引用校验** | 只给页码，不保证「这句话依据哪一条」。paper-qa 用 `pqac-<hash>` 键 + 约束 prompt | ✅ **已补**：`blockId` 引用 + `protocol_kb op verify` |
| **无翻译记忆（TM）** | 缓存按 (文本+语言+模型+术语指纹) 键，**不跨文档复用**；相同句子在第二份文档要重译 | ✅ **已补**：`~/.dsh/protocol-reader/tm/<lang>.jsonl`，按文本+语言+模型键；**复用前用当前术语表门控**（矛盾则不采用）；`invalidate` 同步忘 TM（P1-8） |
| **无译后术语校验** | 术语塞进 prompt 但从不检查译文里是否真用了。Weblate 有 terminology check | ✅ **已补**：`termMisses` + 「术语未命中 N」+ 一键重译 |
| **注释不能导出** | 只能留在 `.protocol-reader/annotations.jsonl`；竞品能写回 PDF、导出 notes.md/BibTeX | ✅ **已补**：写回 `<名称>-annotated.pdf`；`<名称>-notes.md` / `-notes.json`（含引用/评论/页码/元数据）；BibTeX/RIS 未做 |
| **无引文导航** | Sioyek 的 Smart Jump / Portal 我们没有（虽然数据都在） | ✅ **已补**：图/表/章节/条款引用可点击 + 悬停预览卡（页缩略图 + 目标块文本 + 跳转按钮，Portal 简版；P1-9） |
| **术语只来自术语章** | 正文里定义/展开的词（如 RDMA、Requester）不在术语表 | ✅ **已补**：建库自动抽 `terms-auto.tsv`（定义句 + 展开缩略词），IB 得 **120 条候选**；`seed-auto` 并入候选流（P1-10） |
| **无语义检索** | `index.sqlite` 只有两张 FTS5 表，**无任何向量表** | ✅ **已补（可选）**：`semantic.sqlite` 存 384 维 clause 向量（本地 ONNX `multilingual-e5-small`，不联网）；`hybrid` 查询用 RRF(k=60) 融合 FTS5 + 语义；未建索引/无模型时自动退回关键词。IB 实测：中文/改写问法关键词 0 命中，hybrid 能返回条款；建索引 6052 条约 4.7 分钟（一次性）（P2-11） |
| **TM 只有精确匹配** | 差一个冠词或 that/which 就要重译整句 | ✅ **已补（保守）**：角色二元组 Dice ≥ 0.75 + **安全词守卫**（仅 a/an/the/that/which 可不同），且仍需过术语表门控；实测「shall→shall not」(0.944)、"packet→packets"(0.986)、"if→when" 都被拒（P2-12） |
| 无 OCR / TTS / EPUB / 云同步 | 扫描件只能看图 | ⏳ 明确不做（用户已否决 OCR） |

## 6. 改进清单（按 价值 ÷ 成本 排序）

### P0 — 已验证可行，零新依赖，1–2 天量级

| # | 做法 | 参考 | 落点 | 实测结论 | 状态 |
|---|---|---|---|---|---|
| 1 | **注释写回真 PDF** | PDFSandwich / yidu / Okular | `py/annot_export.py` + `POST /api/annotations/export` | ✅ 已跑通：12 个归一化矩形 → `add_highlight_annot` → 重开读回 2 条高亮，评论原样，**仅增 2.4 KB**；源文件 SHA 不变 | **已完成** |
| 2 | **修术语注入的两个缺陷** | BabelDOC（我们已做对一半） | `translate.js` / `docs.js` | ⚠️ 见 §7：60 页批次命中 169 条但**被 60 上限砍掉 109 条**；**10 条子串假命中**。已改为词边界 + 相关性排序；**并修了更严重的缓存键 bug（确认术语后 51 块已缓存译文全部读不出）** | **已完成** |
| 3 | **Smart Jump：图/表/条款引用变可点击页锚** | Sioyek | `src/host/refs.js` + `/api/refs` + `sheet.js` | ✅ 已跑通：知识库 718 个图表条目定位 **718/718 = 100%**；IB 实测 p.291 解出 6 个、p.176 解出 9 个引用 | **已完成** |
| 4 | **答案侧引用校验** | paper-qa | `tools.js` + `kb.js verify` + `/api/kb/verify` | ✅ 键必须是 `blockId`（100% 覆盖且唯一），**不能用条款号**（仅 56% 覆盖、1096 个重复）；实测 unknown-block / page-mismatch 都能抓出 | **已完成** |
| 5 | **译后术语覆盖校验** | Weblate | `translate.js missingGlossaryTerms` + `/api/translate/retry` + 工具栏 | 不用模型：239 条真实译文实测，修掉标识符边界后仅剩 **1 条真漏** | **已完成** |

### P1 — 中等成本，交付价值高

| # | 做法 | 参考 | 落点 | 实测结论 | 状态 |
|---|---|---|---|---|---|
| 6 | **表格单元格回填**（块行 + 词簇分列，`tables.tsv` 加 `cells`/`notes`） | MinerU | `py/kb_build.py` + `kb.js query` + `protocol_kb cells:true` | ✅ **IB 655 张表 → 644 张有单元格矩阵**、42 条脚注；表头多行/换行单元格/紧贴列都正确；建库 +~1.7s；未换解析器、未引模型 | **已完成** |
| 7 | **标注/笔记聚合导出**（`<名称>-notes.md` / `.json`） | inleaf / Zotero | `annotations.js` 格式化 + `exportNotes` + `/api/annotations/export-notes` + 面板按钮 | ✅ 按页分组、引用块 + 评论 + 颜色/状态；`copy:true` 可回文本；源文档不动；BibTeX/RIS 未做 | **已完成** |
| 8 | **内容级 TM 去重**（源文 + 语言 + 模型 → 译文，跨文档复用） | PDF2ZH / OmegaT | `translate.js`（`tmStore`/`tmRemember`/`tmForget` + `ensure`/`translateText` 接入） | ✅ 第二份文档 **0 次模型调用**；**矛盾术语的记忆行被门控拒绝**；`invalidate` 同步删除；真实 239 行缓存可回填 | **已完成** |
| 9 | **引用预览副窗**（Sioyek Portal 简化版） | Sioyek | `refs.js targetBlockId` + `components/ref-preview.js` + `sheet.js` 悬停 | ✅ 悬停 320ms 弹卡：目标页缩略图（110 dpi）+ 目标块文本（图注/表题/条款/标题）+ 「跳到此页」；移动不闪烁 | **已完成** |
| 10 | **自动术语抽取**（正文定义句 + 展开缩略词 → 候选） | BabelDOC / poterminology | `kb_build.build_term_candidates` → `terms-auto.tsv`；`terms.mergeAutoCandidates`；`protocol_terms seed-auto`；面板「补充候选」 | ✅ IB 得 **120 条候选**（Requester/Endport/RO/DA/SDP…）；排除条款号、表格单元、不匹配缩略词；只进候选、不自动生效 | **已完成** |

### P2 — 高成本或需评估

| # | 做法 | 参考 | 落点 | 实测结论 | 状态 |
|---|---|---|---|---|---|
| 11 | 语义召回（FTS5 + 向量双路 + RRF 融合） | sqlite-vec / e5 | `py/embed.py`（ONNX `multilingual-e5-small`，384 维，量化 113MB）+ `src/host/semantic.js`（`rrfFuse` / `SemanticIndex`）+ `kb.js hybridSearch` + `/api/kb/embed`、`/api/kb/semantic` + `protocol_kb op embed` / `query hybrid:true` + KB 面板 | ✅ **改为应用层向量 + RRF**：没有用 sqlite-vec 扩展（Windows 加载未验证、pre-v1），向量存 `semantic.sqlite`，Node 里算余弦 + RRF(k=60)；IB 6052 条可嵌入条款（跳过表格碎片 488 / 目录 535 / 标题 / 图表残留 47）建索引 **~4.7 分钟**（4 线程，一次）；单次查询编码 ~1.5s（进程启动为主）；中文/改写问题 FTS 0 命中 → hybrid 命中相关条款；无索引/无模型/索引过期自动退回关键词并在结果里说明 | **已完成（可选，BYO 模型）** |
| 12 | 模糊匹配 TM（相似度阈值 75% 起） | Toolkit pretranslate | `translate.js`（`fuzzyTokens`/`fuzzySimilarity`/`fuzzyGuard`/`tmFuzzy`，接入 `ensure`/`translateText`/`tmForget`/`statusOf`）+ 工具栏「记忆复用 N（近似 K）」 | ✅ 字符二元组 Dice ≥ 0.75 **且** 仅允许 a/an/the/that/which 差异：冠词/关系代词变体 0 次模型调用复用；`shall→shall not`(0.944)、`packet→packets`(0.986)、`if→when`、`requester/responder` 全部拒绝；命中后写成精确行，不再重复模糊匹配 | **已完成** |
| 13 | 双语 PDF 导出（原页+译文页交错） | PDF2ZH dual | 右栏已有坐标 | — | **不做**（用户 2026-12-17 决定；`docs/PLAN.md` §9 原本也定为不自研：回写双语 PDF 成本最高、失败模式最多；译文形态维持双栏对照 + 选区即时翻译） |
| 14 | OCR / TTS / EPUB / 云同步 | — | **明确不做**（用户已否决 OCR；其余超出定位） | — | — |

## 7. 三条被实测纠正的判断

这部分比清单本身更重要——**不实测就会做错方向**。

**① 「我们整份术语表塞进 prompt」——错。**
我们早已按批次命中注入（`glossaryFor` 只取本批出现的术语）。但实测发现两个真缺陷：

```
60 页批次 → 命中 169 条 → 被 slice(0,60) 砍掉 109 条（64%）
169 条中有 10 条是子串假命中：AM / CI / FEC / Gb/s / IOU / PD / RC / UC / UD / WQ
```

原因是 `haystack.includes(term)` 无词边界，`AM` 会匹配到 `parameter` 里。**改法**：词边界匹配 + 按「术语长度 × 出现次数」排序后取前 N，而不是按表内顺序截断。

**② 「用条款号做引用键」——错。**
实测我们自己的 7353 条条款：`requirement` 类只有 **37%** 带编号，且 `unique_clause_ids` 2829 个里 **1096 个被多条条款共用**（如 `0.1.1`）。用条款号校验会导致三分之二的规范性条款无法被引用、且同名条款张冠李戴。**正确键是 `blockId`：7353/7353 = 100% 覆盖且零重复。**

**③ 「换更好的 PDF 解析器」——不必。**
marker / MinerU / docling 的增益主要在**扫描件、复杂表格、公式**；我们是 born-digital 标准，PyMuPDF 的 words+blocks 已够用，换解析器的收益抵不上模型下载与打包成本。**只在表格上补 #6 即可。**

## 8. 不做什么（明确否掉）

- **把建库交给 LLM+RAG**：协议标准高度结构化，规则+版面更可控、可审计、可机械校验。
- **换 PDF 解析器**：见 §7③。
- **immersive-translate 源码**：已闭源，无可借鉴。
- **OCR / 云同步 / 多格式**：超出「协议精读」定位。
- **双语 PDF 导出（P2-13，原页+译文页交错）**：用户 2026-12-17 明确不做。译文形态保持**双栏对照 + 选区即时翻译 + 注释写回**；PDF2ZH 式的保排版成品导出不追。

## 9. 结论

三条赛道的第一梯队分别是 Sioyek（交互）、Zotero（生态）、paper-qa（引用严谨）。我们的技术基线应当参照 **Sioyek**（引文导航、注释导出），产品纵深参照 **paper-qa**（答案侧引用校验），而**不必**去拼 PDF2ZH 的成品导出或 MinerU 的解析广度。

真差距只有三处：**答案侧引用校验、表格单元格、语义召回**。前两处**不引入任何模型**就能补上，且都已有实测验证——现已全部落地（P0-4、P1-6）。语义召回也已落地为**可选**能力（P2-11：本地 e5 + RRF 混合检索，无模型时退化为纯 FTS），模糊 TM（P2-12）同步补齐。双语 PDF 导出（P2-13）经用户决定不做。**P0–P2 清单至此全部结项**（已做的已实测；不做的已记录决定）。
