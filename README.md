# 协议阅读器 · Protocol Reader

DeepSeek Harness（DSH）右侧栏插件：精读 PDF / DOCX 技术标准与协议文档。

不是"把 PDF 塞进侧栏"——它在同一块阅读面上叠加了 **页锚知识库、双语对照翻译、术语库、高亮标注、AI 条款解释、引用校验与语义混合检索**，并为对话里的 Agent 提供 5 个可回跳页码 / 块号的工具（`protocol_doc` / `protocol_explain` / `protocol_annotations` / `protocol_kb` / `protocol_terms`）。

所有标准约定（条款号、义务词、图表标题、术语章）都由建库时从文档自身探测，**没有针对某个标准的硬编码**。

## 功能

- **PDF / DOCX 阅读**：默认本机 Python 解析（PyMuPDF，支持 DOCX）；也可切到内置 pdf.js 在浏览器渲染（无 Python 的机器也能读 PDF）。自动模式在 Python 不可用时自动降级。
- **页锚知识库**：章节 / 条款 / 图 / 表（含单元格矩阵）/ 术语表 / 自动术语候选 / FTS5 索引，全部带页码与可校验的 `blockId`；支持任意标准、任意语言约定。
- **双语对照**：左侧原页、右侧按原版面几何排版的译文；按「当前页 -1 .. +2 页」窗口按需翻译并缓存（后续两页自动预取）；「全书翻译」是后台任务，遇到可见窗口请求会让位（park / resume）。
- **术语库**：每份文档独立，建库自动带入术语章；AI 生成候选，人工确认后全篇强制统一译名；可导出 / 导入 TSV。
- **标注与导出**：高亮 / 评论以「引用文本 + 词区间 + 归一化矩形」锚定；可写回 PDF 注释、导出 `<名称>-notes.md` / `.json`。
- **AI 解释**：条款结构化为「义务强度 / 责任主体 / 前置条件 / 交叉引用 / 歧义点」，引用页码由文档自身解析。
- **Smart Jump + 引用预览**：图 / 表 / 条款 / 章节引用可点击，悬停弹出目标页缩略图与目标块文本。
- **跨文档翻译记忆**：按「源文 + 语言 + 模型」复用旧译文，过当前术语表门控；支持保守的模糊匹配（仅 `a/an/the` 在相同位置互换可复用；比较符、正负号、单位、`that/which`、`shall`→`shall not` 等任何差异一律重译）。
- **可选语义召回**：本地 ONNX `multilingual-e5-small` 向量 + FTS5，以 RRF(k=60) 融合，支持英文改写与中文提问召回英文条款；无模型 / 未建索引时自动退回关键词检索。
- **Agent 工具**：见 `docs/DETAIL.md`。

## 目录结构

```
index.js                Host 插件入口（Cordis）：装配服务、HTTP 路由、Agent 工具、提示词段
cordis.patch.yml        DSH bundle 注入声明
package.json            插件清单 / 构建与测试脚本
build.mjs               esbuild 构建脚本：client.js、client.pdfjs.js、worker、pdf.js 资源
src/host/*.js           Host 服务（docs / translate / kb / semantic / terms / annotations / explain / refs / render / routes / tools）
src/client/*.js         Client 阅读器（reader.js、hooks.js、components/、panels/、pdfjs-*.js；React 由 rt.js 注入）
py/*.py                 Python：docmodel / render_server / kb_build / embed / annot_export
tests/*.test.mjs        Node 回归测试（19 套，576 项通过 / 4 项跳过）
tests/kb.test.py        Python 建库测试（57 项）
tests/local-host.mjs    内嵌测试 Host（无 DSH 桌面端时自动启用）
tests/harness.mjs       测试 harness（HTTP 客户端、断言、Host 地址）
assets/pdfjs/           pdf.js 运行时资源（cmaps / standard_fonts / wasm，由 build.mjs 复制）
legacy/                 早期单体客户端（仅存档）
docs/                   设计、进度、审计、竞品对比、详细说明
samples/                合成测试用 PDF/DOCX 及生成脚本（PDF 含真表格、脚注等）
tools/                  构建辅助脚本
```

## 环境要求

- **Node.js**：本地构建 / 测试需 Node ≥ 22.5（使用 `node:sqlite`；实际验证 Node 24.20）。插件运行使用 DSH 自带运行时。
- **Python 3.10+**（实际验证 3.12）及依赖：
  ```powershell
  pip install -r requirements.txt
  ```
  核心为 `PyMuPDF`、`python-docx`、`Pillow`；`numpy` / `onnxruntime` / `tokenizers` 仅语义召回需要（没有它们时知识库仍可关键词检索）。
- **Node 构建依赖**（仅开发 / 构建 / 测试需要）：`esbuild`、`pdfjs-dist`（版本见 `package.json` 的 `devDependencies`）。

## 构建

```powershell
npm install
node build.mjs
```

产物：`client.js`（主客户端，未压缩）、`client.pdfjs.js`（pdf.js 备选渲染块）、`src/client/pdfjs-worker-b64.js`（worker 内联 base64）、`assets/pdfjs/*`。这些构建产物已随仓库提交，克隆后可直接加载；修改 `src/client/` 或升级 `pdfjs-dist` 后重新运行 `node build.mjs`。

## 安装到 DSH

本仓库是一个 DSH profile bundle。在 DSH profile（如 `~/.dsh/profiles/desktop/package.json`）中把本目录链接为依赖，并加入 bundles 列表：

```json
{
  "dependencies": {
    "@local/dsh-protocol-reader": "link:C:/path/to/protocol-reader"
  },
  "dsh": {
    "profile": {
      "bundles": ["...", "@local/dsh-protocol-reader"]
    }
  }
}
```

重载后，在对话 / 文件树中点开 `dsh-resource://` 或本地 `.pdf` / `.docx` 路径即可在右侧栏打开「协议阅读器」标签页。也可在 DSH 插件管理中启停 / 重载：`plugin_manager set_bundle false/true @local/dsh-protocol-reader`。

## 测试

```powershell
node tests/run.mjs
```

- 默认优先使用 `PROTOCOL_READER_HOST`（形如 `http://127.0.0.1:<port>/protocol-reader`，带 `/protocol-reader` 后缀）指向的真实 Host。
- 若不可达，自动启动 `tests/local-host.mjs` 内嵌 Host（真实 `index.js apply()`，随机端口；知识库 / 翻译记忆用临时目录；夹具页模型缓存复用 `samples/.protocol-reader`，首次克隆时会由 Python 自动重建）。
- 内嵌 Host 不含 LLM，因此 4 项需要真实模型的测试（划选翻译、块翻译、explain）标为 **SKIP**；其余全部实际执行。最近结果：**576 通过 / 4 跳过（JS）+ 57/57（Python 建库）**，19 套，约 25 秒。
- 只跑 Python 建库测试：`python tests/kb.test.py`。

## 可选语义召回

模型文件不随仓库分发（约 129 MB）：

1. 取 `Xenova/multilingual-e5-small` 的 `tokenizer.json`、`onnx/model_quantized.onnx`（Hugging Face 或镜像 `hf-mirror.com`）；
2. 放到 `~/.dsh/protocol-reader/models/multilingual-e5-small/`（或用环境变量 `PROTOCOL_READER_EMBED_MODEL` / 配置 `embedModelDir` 指定目录）；
3. 在知识库面板点「构建语义索引」，或 `python py/embed.py build <kbDir> --force`，或让 Agent 调 `protocol_kb op embed`；
4. 之后用 `protocol_kb op query`（`kind: "clauses"`, `hybrid: true`）或 `/api/kb/query?hybrid=1` 做关键词 + 语义混合检索。

状态：`python py/embed.py status <kbDir>`。KB 重建后旧索引会被标为 `stale` 并自动降级为关键词检索，重跑 `embed` 即可恢复。

## 配置

插件行配置（`cordis.patch.yml` 的 `config` 或 profile 配置）：

| 键 | 说明 |
|---|---|
| `pythonPath` | 指定 Python 解释器（默认 `python`） |
| `cacheRoot` | 文档缓存根目录（默认文档旁的 `.protocol-reader/<hash>`） |
| `kbRoot` | 知识库根目录（默认 `~/.dsh/protocol-reader/kb`） |
| `tmRoot` | 跨文档翻译记忆目录（默认 `~/.dsh/protocol-reader/tm`） |
| `authMode` | `permissive`（默认）或 `strict`（要求 `x-pr-token`） |
| `translateModel` | `{ provider, model }`，翻译模型路由；缺省用会话 / profile 默认模型 |
| `explainModel` | 解释所用模型（缺省同上） |
| `embedModelDir` | 语义模型目录（缺省 `~/.dsh/protocol-reader/models/multilingual-e5-small`） |

## 文档

- [`docs/DETAIL.md`](docs/DETAIL.md) — 功能与使用详解
- [`docs/PROGRESS.md`](docs/PROGRESS.md) — 当前状态、逐轮实现记录、已知问题（**以此为准**）
- [`docs/PLAN.md`](docs/PLAN.md) / [`docs/PLAN-V2.md`](docs/PLAN-V2.md) — 设计与后续计划
- [`docs/COMPARISON.md`](docs/COMPARISON.md) — 竞品对比与 P0–P2 落地结论
- [`docs/AUDIT.md`](docs/AUDIT.md) — 回归审计报告（2026-12-11）

## 已知限制

- 扫描件（无文本层）只显示页图，不支持 OCR、标注与建库。
- DOCX 依赖本机 Python（pdf.js 不解析 DOCX）；复杂版式会退化为单栏顺序流。
- 浏览器渲染路径下没有 Host 页模型，「全书翻译」不可用，仍可窗口内对照翻译。
- 表格单元格为基于词框几何的启发式；合并单元格 / 跨页续表可能缺失或少行。
- 语义召回质量：e5-small 对英文改写较好，中文→英文技术条款为"相关但非精确"；模型需自行安装。
- 项目目前**未附开源许可证**（`package.json` 标为 `UNLICENSED`）；在添加 LICENSE 之前默认保留所有权利。
- 构建出的 `client.pdfjs.js` 内含 [pdf.js](https://github.com/mozilla/pdf.js)（Apache-2.0），`assets/pdfjs/` 为其运行时资源。
