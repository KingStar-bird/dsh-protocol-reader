# 协议文献阅读器 · 回归审计报告（只读）

> 审计对象：`C:\xiaojinxing\AI_Project\DSH 插件\协议文献阅读器` v0.9.0
> 审计时间：2026-12-11 15:36–15:45（Asia/Shanghai）
> 运行实例：DSH Web GUI `http://127.0.0.1:61078`，插件路由前缀 `/protocol-reader`，`authMode: permissive`
> 方法：读源码 + 用 `node:http` 对运行中的 Host 逐路由实测（主脚本 94 次探测 + 补充 18 次来源/方法/缺参/类型探测，网络失败按约定重试 2 次）+ 静态扫描
> 约束遵守：未修改任何源码，未运行 `build.mjs`，未 reload 插件，未调用 `plugin_manager`

## 0. 审计快照与边界（先读这一段）

- **并发改动**：审计期间另一个 agent 正在改 Host 半边。审计开始时读到的 `src/host/docs.js` 为 806 行/27,191 B；15:40:57–15:41:09 期间新增了 `src/host/render.js`（10,419 B）并重写了 `docs.js`（33,467 B），`py/render_server.py`、`py/docxmodel.py` 也在 15:39–15:40 被改；审计结束后 `index.js` 也被改（新增 `docs.renderPool.dispose()` 生命周期，`index.js:54-56`）。运行中的进程仍是审计前加载的 v0.9.0 代码，所以：**HTTP 实测结果对应旧版运行时，源码卫生/文档核对对应审计开始时读到的版本**。`src/host/routes.js`（15:20:56）与 `src/client/**` 在审计窗口内未再变化；进行中的 Host 改动本报告不评价。
- 因此本报告**不把 P11-1（常驻渲染进程）实现缺失算作缺陷**——它属于进行中的工作（见 §7 的 D6）。
- **隔离写入**：所有会写数据的探测（标注、术语、翻译任务、KB 构建）都跑在 `.tmp-audit/fixture.pdf`（`samples/test-protocol.pdf` 的字节副本）上，其缓存落在 `.tmp-audit/.protocol-reader/`，结束已删除。
- **审计自身造成的一次真实数据变更（已恢复）**：KB 构建探测用副本建库时，因 `kbId` 只按内容哈希生成，副本与 `samples/test-protocol.pdf` 得到同一个 `kbId=e44af17a7bf8`；随后 `POST /api/kb/remove` 把原文档在注册表中的条目一并删掉了（这正是 R1）。已通过重新对原文档建库把注册表条目恢复，并核对 `registry.json` 与原文件路径一致；这就是这条缺陷的实证。
- 未验证项单独标注：`npm test` 全绿、真机鼠标/键盘交互、strict 模式运行时、桌面壳 `dsh-app://` 来源、IB 1981 页的真实重路径（未跑 45 s 建库/整书翻译）。

---

## 1. 总览

**一句话结论**：30 条 path / 32 个 method+path 端点全部可达，错误路径都返回结构化 JSON，整个探测过程 **0 次 500、0 次崩溃**；主流程（读页、搜索、SSE 解释、标注、术语、KB 构建与 FTS5 查询、DOCX）实测可用。但存在 **1 个已复现的知识库注册表数据丢失缺陷**、**1 个本地任意文件读取面**、**strict 模式与 pdf.js 备用路径的 token 缺失**，以及搜索开关/诊断/快捷键等 16 项功能与体验问题；文档（PROGRESS / PLAN-V2 / DETAIL）与实现共有 **14 处不符**。

### 问题计数（按严重级）

| 严重级 | 数量 | 编号 |
|---|---|---|
| 严重（会崩 / 丢数据 / 安全暴露） | 3 | R1–R3 |
| 功能失效 | 6 | R4–R9 |
| 体验缺陷 | 7 | R10–R16 |
| 代码卫生 | 10 | R17–R26 |
| 文档与实现不符（独立章节 §7） | 14 | D1–D14 |
| **合计** | **40** | |

> 注：R1 是实测复现的数据一致性问题；R2 是本地/同源威胁模型下的安全面；其余为代码或契约问题。没有发现会直接让阅读器崩溃（白屏）的问题——错误边界（`src/client/boundary.js`）与路由 try/catch 都工作正常。

---

## 2. 路由矩阵（逐条实测）

从 `src/host/routes.js` 枚举：**29 个 path、32 个 method+path 端点**（`/api/annotations`、`/api/lite/annotations`、`/api/terms` 各有 GET/POST 两个分支）。全部实际调用。耗时为首轮/热态混合值，LLM 路由包含模型时间。

| # | 路由 | 实测状态 | 耗时 | 结果 / 备注 |
|---|---|---|---|---|
| 1 | `GET /` | 200 | 1 ms | 与 `/api/ping` 同体：`{ok,version,token,authMode,python,time}` |
| 2 | `GET /api/ping` | 200 | 5 ms | `ok:true`，`authMode:"permissive"`，`token:false`（未带 token） |
| 3 | `GET /api/diag` | 200 | 0 ms | `clientErrors/requests/builds`；请求日志滚动 60 条 |
| 4 | `POST /api/log` | 200 | 1 ms | `{ok:true}`；写入内存诊断（见 R11：会被当成"错误"显示） |
| 5 | `GET /api/doc` | 200 | 2 ms | PDF/DOCX 均 `status:"ready"`（缓存已存在）；不校验 method（POST 也返回同样结果） |
| 6 | `GET /api/model` | 200 | 2–3 ms | `pages` 数组；不传 `pages` 时默认 `from..from+2`（1,2,3），不是错误 |
| 7 | `GET /api/page` | 200 | 29 ms | `image/png` 33,093 B；带 `If-None-Match` 复测 **304**（30 ms，0 B） |
| 8 | `GET /api/search` | 200 | 2 ms | `q=C9-26` → p.9，1 命中，偏移 209–214；空 q → 空结果 |
| 9 | `GET /api/translate/blocks` | 200 | 1 ms | p.1–2 共 16 块全部 `missing`，`status.state:"idle"`（无缓存译文） |
| 10 | `POST /api/translate/start` | 200 | 5 ms | `blocks:16`，`status.state:"running"`；作业异步 |
| 11 | `GET /api/translate/status` | 200 | 13 ms | `running`，model=`bitintelgence/deepseek-v4.1-flash` |
| 12 | `POST /api/translate/stop` | 200 | 1 ms | `stopped:true`；**但随后 status 变成 `partial` + 16 条 failed（R7）** |
| 13 | `POST /api/translate/text` | 200 | 1,056 ms | 选区翻译成功：`{text:"响应方不得提前发出完成信号。",model:…}` |
| 14 | `GET /api/annotations` | 200 | 1 ms | 返回 2 条既有标注（`samples` 缓存），逐条重锚 |
| 15 | `POST /api/annotations` | 200 | 2–9 ms | create/comment/update/delete 四动作均生效；坏 action → 400 `bad-action` |
| 16 | `POST /api/explain` | 200 | 2,259 ms | 结构化解释；`crossRefs` 由 Host 解析出页码（9.6.1.5.1 → p.9） |
| 16b | `POST /api/explain?stream=1` | 200 | 191 ms | `text/event-stream`，35 个事件（34 delta + done），done 带完整 explanation |
| 17 | `GET /api/kb/list` | 200 | 1 ms | 3 个 KB；`root=~/.dsh/protocol-reader/kb` |
| 18 | `GET /api/kb/status` | 200 | 2 ms | PDF fixture `ready/fresh:true`，`stats{sections:11,clauses:11,figures:3}` |
| 19 | `POST /api/kb/build` | 200 | 18 ms（+16 ms 后 ready） | 返回 `state:"running"`，随后 `kb/status` 为 ready（fixture 建库 59 ms） |
| 20 | `POST /api/kb/remove` | 200 | 1 ms | 真删：`removed:true,directoryRemoved:true`；不存在 → `removed:false` |
| 21 | `GET /api/kb/query` | 200 | 11 ms | `pages`/`clauses` 均走 `via:"fts5"`（clauses 命中 10 条）→ 可选扫描降级 |
| 22 | `GET /api/kb/info` | 200 | 2 ms | 11 个产物齐全（含 `index.sqlite` 77,824 B、chapters=3） |
| 23 | `GET /api/probe` | 200 | 1 ms | `python:true, pymupdf:true, pillow:true, docx:true, pdf:true, docxFormat:true` |
| 24 | `GET /api/raw` | 200 | 2 ms | PDF 25,476 B、`application/pdf`；**DOCX 也标 `application/pdf`（R9）；任意文件都能读（R2）** |
| 25 | `GET /api/static/*` | 200/403/404 | 0–9 ms | `cmaps/78-EUC-H.bcmap` 200（2,404 B）；`..%2F..%2Findex.js` → **403**；不存在 → 404 |
| 26 | `GET /api/chunk` | 200 | 4 ms | `text/javascript`，1,763,241 B（pdf.js 备用渲染 chunk） |
| 27 | `GET /api/lite/annotations` | 200 | 0 ms | `items` 2 条；坏 address → 200 `ok:false,code:not-a-file-address` |
| 28 | `POST /api/lite/annotations` | 200 | 2 ms | create/delete 生效；坏 action → 400 `bad-action` |
| 29 | `POST /api/lite/translate` | 200 | 915 ms | 1 块译出（`translations.p0001b000`），`failed:[]` |
| 30 | `POST /api/lite/explain` | 200 | 1,635 ms | 结构化解释；无 Host 页模型，`crossRefs[0].page:null`（符合"不猜页码"设计） |
| 31 | `GET /api/terms` | 200 | 0 ms | 2 条已确认术语（`samples` 手工表），`stats.active:2` |
| 32 | `POST /api/terms` | 200 | 3–851 ms | merge/generate(proposed 1, 851 ms)/confirm/import/export/remove 全部生效；坏 action → 400 |
| — | `GET /api/no-such-route` | 404 | 0 ms | `{ok:false,code:"no-route",path,version}`；未知路由行为正确 |
| — | `HEAD /api/ping` | 200 | 0 B | Node 正常抑制 body；`POST /api/doc` 也返回 200（method 校验不统一，见 R14） |

**未出现 500**：审计期间 `/api/diag` 的请求状态集合为 `[200,400]`，没有任何 500；Host 侧 catch 分支没有被触发。

---

## 3. 侧栏面板清单（8 个）

侧栏按钮在 `src/client/reader.js:845-854`，8 个分支都在 `reader.js:855-997` 有对应渲染分支，按钮可逐一点到（分支可达性静态确认；真机点击未验证）。

| 面板 | 实现位置 | reader 引用 | props 完整性 | 空状态 / 错误状态 | 结论 |
|---|---|---|---|---|---|
| 目录 | `components/outline.js` + `utils.buildOutlineTree` | `reader.js:958-962` | `node,depth,onJump` 齐全（`outline.js:30` 连 title 一起传，支持"按标题定位"） | 空：`reader.js:960` "这份 PDF 没有书签"；无错误态需求 | ✅ |
| 缩略图 | `panels/thumbs.js` | `reader.js:950-957` | `source,doc,currentPage,onJump` 齐全 | 0 页：`thumbs.js:116` 提示；单图失败显示 ✕/页码 | ✅（`sx` 导入未用，R22） |
| 搜索 | `panels/search.js` | `reader.js:963-970` | `source,onJump,onMatches,onActive` 齐全 | loading / error / "没有命中" / 未就绪 都有 | ⚠️ 开关一拍的 bug（R5）、高亮残留（R10） |
| 标注 | **内联在 reader.js**（无独立组件） | `reader.js:885-949` | 用 `notes.items / focusAnnotation / editionNote / deleteNote / saveNoteComment`，完整 | 空：`reader.js:887`；**无 loading/error 态**（R16） | ⚠️ |
| 解释 | `components/explain.js`（`ExplainCard`） | `reader.js:878-884` | `state,onJump,onRerun` 齐全 | idle/loading/error/ready 四态齐全 | ✅（SSE 实测 34 delta + done） |
| 术语 | `panels/terms.js` | `reader.js:855-864` | `address,onApplied` 齐全 | loading/error/无地址/空表/筛选空 都有 | ⚠️ 任一失败动作会清空表格（R12） |
| 知识库 | `panels/kb.js` | `reader.js:865-877` | `address,onOpenPath`（`SIDEBAR` 空时有保护） | loading/building/ready/absent/failed 都有 | ⚠️ 轮询副作用、错误不清理（R13）、删除无确认（R3） |
| 信息 | **内联在 reader.js** + `panels/diagnostics.js` | `reader.js:971-997` | `parsed/address/doc/diagOpen`；`DiagnosticsPanel{open,onToggle}` 齐全 | 信息本身总有内容；诊断面板有 error/慢请求 | ⚠️ 诊断 ⚠ 计数误报（R11） |

> 8 个面板全部"存在且被 reader 引用"：6 个是组件文件，2 个（标注、信息）是 reader 内联分支，没有缺失的 render 分支或漏传 props 的硬错误。

---

## 4. 快捷键矩阵

实现集中在 `src/client/reader.js:660-740`（窗口级监听，`reader.js:743-747`），焦点守卫在 `reader.js:663-665`。

| 键 | 行为 | 分支可达 | preventDefault 位置 | 结论 / 问题 |
|---|---|---|---|---|
| `Ctrl+F` | 打开搜索并聚焦 | ✅ `:670-675` | 先 `preventDefault` 再改状态 ✅ | ✅（覆盖浏览器查找，符合文档） |
| `Esc` | 关浮条/清选区；搜索→目录 | ✅ `:676-681` | 不需要（无默认行为） | ⚠️ 不清 `searchMatches/searchHit`，页面上的黄色命中高亮会残留（R10） |
| `Ctrl+=` / `Ctrl++` | 放大 | ✅ `:682-687` | 先 preventDefault ✅ | ✅（`key==='+'` 兼容 Shift+= 布局） |
| `Ctrl+-` | 缩小 | ✅ `:688-693` | ✅ | ✅ |
| `Ctrl+0` | 适宽 | ✅ `:694-699` | ✅ | ✅ |
| `j` / `PageDown` | 下一页 | ✅ `:702-706` | 在 `jumpToPage` 之后（同步调用，可接受） | ✅ |
| `k` / `PageUp` | 上一页 | ✅ `:707-711` | 同上 | ✅ |
| `Home` / `End` | 首页 / 末页 | ✅ `:712-721` | ✅ | ✅ |
| `n` / `p` | 下一/上一主要章节 | ✅ `:722-729` | 仅在有目标时 preventDefault（无目标时无需） | ✅ 依赖 `adjacentSectionRow`；无大纲时静默无动作（合理） |
| `b` | 双语开关 | ✅ `:730-734` | ✅ | ✅ |
| `t` / `g` | 术语 / 知识库面板 | ✅ `:735-739` | ✅ | ✅（`g` 是文档快捷键表之外的补充，信息面板 `:991` 有写） |
| 输入框内所有键 | 不拦截 | ✅ `:663` | — | ✅ 搜索框自己的 Enter/Shift+Enter/Esc 生效 |

**死分支/键位冲突**：未发现完全不可达的分支，也没有两键语义冲突。唯一实质问题是焦点守卫的**例外**：`target === document.body` 时放行（`reader.js:665`），若两个阅读器标签页同时挂载，按 `j/k` 会同时驱动两个实例，与 `PROGRESS.md:583` 的"多个标签页不会互相抢键"不符（R8，静态确认，未做双标签真机验证）。

---

## 5. 错误路径

| 场景 | 请求 | 实际返回 | 是否优雅 |
|---|---|---|---|
| 文件不存在 | `GET /api/doc?address=<no-such.pdf>` | 200 `{ok:false,status:"missing-file",message:"ENOENT…"}` | ✅ 结构化；但把绝对路径回显给调用方（本地可接受） |
| address 格式非法 | `GET /api/doc?address=not-an-address` | 200 `{ok:false,status:"unresolved",resolved.reason:"not-a-file-address"}` | ✅ |
| 缺 address | `GET /api/doc`、`/api/model`、`/api/annotations`、`/api/translate/status` | 200 `{ok:false,status:"unresolved"}` | ✅ 一致 |
| 缺 address（例外） | `GET /api/kb/status` | 200 **`{ok:true,status:"unresolved"}`** | ⚠️ 与上面的 ok:false 约定不一致（R14） |
| 缺必填参数 | `GET /api/model`（不给 pages） | 200 `ok:true`，按 `from=1` 返回 3 页 | ✅ 默认值兜底，不是错误 |
| 无效正则 | `/api/search?regex=1&q=C9-(` | 200 `{ok:true,error:"bad-regex",message:"Unterminated group",hits:[]}` | ⚠️ 不崩、面板能识别，但 `ok:true` + `error` 的契约需要调用方同时看两个字段（R14） |
| 不存在的 kbId | `GET /api/kb/query` / `info` / `POST /api/kb/remove` | 200 `ok:false` + `message`/`code:"not-found"`/`removed:false` | ✅ |
| 缺 kbId | `GET /api/kb/query`、`POST /api/kb/remove` | 400 `code:"missing-kbid"` | ✅ |
| 页码 0 / 999999 / 非数字 | `GET /api/page?p=…` | 400 `{ok:false,code:"page-out-of-range",pages:12}` | ✅（响应缺 `version`，R14） |
| raw 缺 address | `GET /api/raw` | 400 `missing-address` | ✅ |
| raw 非法 address | `GET /api/raw?address=nope` | 200 `ok:false,code:"not-a-file-address"` | ✅ |
| raw 文件不存在 | `GET /api/raw?address=<no-such.pdf>` | 404 `{ok:false,code:"not-a-file"}` | ✅ |
| 标注坏 action | `POST /api/annotations`、`/api/lite/annotations` | 400 `bad-action` | ✅ |
| 术语坏 action | `POST /api/terms` | 400 `bad-action` | ✅ |
| 解释空文本 / 超长 | `POST /api/explain` | 400 `empty-text` / 400 `text-too-long(12000)` | ✅（route 先开了文档才校验文本，代价是多一次 open） |
| 选区翻译空 / 超长 | `POST /api/translate/text` | 400 `empty-text` / 400 `text-too-long` | ✅ |
| lite 解释空文本 | `POST /api/lite/explain` | 400 `empty-text` | ✅；但**无长度上限**（R15） |
| 翻译 start/stop 坏 address | `POST /api/translate/start\|stop` | 200 `ok:false,status:"unresolved"` | ✅ |
| KB 构建缺 address | `POST /api/kb/build {}` | 400 `missing-address` | ✅ |
| KB 构建不可打开的文档 | `POST /api/kb/build {address:不存在}` | 200 `{ok:false,code:"build-failed",message:"cannot open document: missing-file"}` | ✅ |
| 静态资源路径穿越 | `GET /api/static/..%2F..%2Findex.js` | 403 `text/plain: forbidden` | ✅ |
| 跨域来源 | `Origin: http://evil.example` / `null` / `dsh-app://shell` | 403 `{code:"cross-origin"}` | ✅ 拒绝；⚠️ `dsh-app://` 也被拒（桌面壳来源场景未验证） |
| 未知路由 | `GET /api/no-such-route` | 404 `no-route` | ✅ |
| 超大 JSON body | 未测 | — | 未验证（`readJsonBody` 超限会 `req.destroy()` 并 resolve undefined，行为依赖 socket 状态） |

---

## 6. 代码卫生

扫描范围：`src/**`（39 个文件）、`index.js`、`build.mjs`、`tests/**`。静态扫描未发现 `TODO`/`FIXME`/`XXX`/`HACK`（0 处）；`src/client` 的 JS **字符串字面量**中没有裸中文（全部 `\uXXXX` 转义，与 PROGRESS 的约定一致；注释里的中文正常）。

### 6.1 未使用的导入

- `src/client/panels/thumbs.js:9` — `import { sx } from '../utils.js'`，全文件 0 处使用。
- `src/host/tools.js:12` — `import { isAbsolute, normalize } from 'node:path'`，`isAbsolute` 0 处使用。

### 6.2 未使用的导出 / 冗余导出

**真正无人引用（死导出）**：

- `src/client/rt.js:29` `rtReady`（全仓库无引用）。
- `src/host/address.js:131` `stemOf`（无引用）。
- `src/host/address.js:143` `defaultCacheRoot`（无引用）。
- `src/client/utils.js:202` `adjacentSectionPage`：生产代码不用它——`reader.js:646-649` 用的是 `adjacentSectionRow`；只有 `tests/utils.test.mjs` 在用（测试包装器，见 D17）。

**只在声明文件内部使用、被多余导出**（共 20+ 个，`export` 列表见括注）：

- `src/client/components/common.js:152` `SHAPE_REPORTED`（同文件用）。
- `src/client/hooks.js:293` `EMPTY_BLOCKS`（同文件用）。
- `src/client/sources.js:382` `MODEL_PENDING/PDFJS_PENDING/loadPdfjs/openHostSource/openBrowserSource/rememberSource/rememberModel`（均同文件用）。
- `src/client/utils.js:313` `decodeSegment`（同文件用）。
- `src/client/components/sheet.js:321` `AnnotationLayer`、`src/client/components/translation.js:164` `TranslationPage`（同文件用）。
- `src/host/routes.js:28` `sendJson`（同文件用）。
- `src/host/address.js:107` `fallbackCacheDirOf`（同文件用）。
- `src/host/annotations.js:26,29,42,59,106` `COLORS/normalizeForCompare/pageIndex/lineRects/anchorOnPage`（同文件用）。
- `src/host/docs.js:41` `snapDpi`（同文件用）。
- `src/host/explain.js:40,76` `partialPlain/parseJsonObject`（同文件用）。
- `src/host/kb.js:31` `defaultKbRoot`（同文件用）。
- `src/host/translate.js:59` `parseJsonArray`（同文件用）。
- `src/host/terms.js:29,40,69,96` `TERMS_FILE/parseTerms/formatTerms/dedupeEntries`（前三个同文件用；后三个 `tests/api.test.mjs:269` 用）。
- `src/host/tools.js:29` `toFileAddress`（同文件用）。

> 影响：不是运行缺陷，但 `utils.js` 的 `adjacentSectionPage` 与 `PROGRESS` 的说法已经不一致（D17），建议要么让 reader 改用它，要么删掉。

### 6.3 未使用的样式项

- `src/client/styles.js:48-52` `S.btn`
- `src/client/styles.js:53-56` `S.btnActive`

两个都 0 引用：按钮外观已改由 `.pr-btn/.pr-btn--active` CSS 类承载（`src/client/diagnostics.js:115-159`、`components/common.js:18-27`）。保留它们只会让下一个人误用。

### 6.4 死代码 / 死分支 / 逻辑瑕疵

| 位置 | 问题 |
|---|---|
| `src/client/components/translation.js:33` | `const first = rows[0]` 出现在 `const rows = []`（`:51`）之前，处于 TDZ，必然抛 `ReferenceError`；被 `:44-48` 的 `catch {}` 吞掉，所以 `LAYOUT_REPORTED` 这条布局诊断**永远报不出来**（`done` 在 `:31` 已置 true）。不崩，但诊断功能形同虚设。 |
| `src/host/translate.js:126,131` | `resolveModel(agent)` 的 `agent` 参数未使用；`:131` `const selection = agent && typeof agent.model === 'function' ? undefined : undefined` 是永远得到 `undefined` 的无意义表达式（后面 `:144` 又声明了同名 `selection`）。 |
| `src/host/translate.js:206-208` | 翻译缓存压缩只丢弃"有 `fp` 且 `fp` 不一致"的行；**没有 `fp` 的历史行被保留**。但缓存的查找键已改为含 `fp`（`:32-37`），这些行永远不可能命中，只会永久堆积——与同文件 `:189-191` 的注释和 `PLAN-V2.md:59` 的"含没有 fp 的历史条目也要丢弃"相矛盾（R18）。 |
| `src/host/terms.js:217` | `this.docs.cacheOwners` 在所有 Host 源码中都没有定义（全仓库仅此一处引用），该分支永远走 `undefined` 回退；`sourcePathOf` 实际依赖 `doc.json.path` 兜底（`docmodel/docxmodel` 都写了这个字段，所以功能不坏）。 |
| `build.mjs:64` | `const total = (await import('node:fs/promises')).then ? 0 : 0` + `void total` 是无意义语句。 |
| `src/host/translate.js:479-485` | `/api/translate/stop` 存在，但 client 半边没有任何调用（grep 无 `/api/translate/stop`），也没有停止按钮；该能力只暴露给外部 HTTP 调用方（R25）。 |
| `src/client/reader.js:283-313` | `requestTranslation` 的 `useCallback` 依赖数组是 `[]`，但内部用了 `address`（`:300`）；`runExplain`（`:508-554`）的依赖缺 `source`/`doc.fileName`；`deleteNote`（`:475-482`）与 `saveNoteComment`（`:485-493`）的依赖缺 `annotationRoute`。标签页地址/渲染器切换时存在拿到旧值的可能（R26）。 |

---

## 7. 文档与实现不符（重点）

以下每条都用"文档原文行号 vs 代码行号"对照；按重要性排序。

| # | 文档声明 | 代码实际 | 判定 |
|---|---|---|---|
| D1 | `PROGRESS.md:58` 记录 P0 验收：`GET /protocol-reader/api/describe?address=...` 解析并 stat 成功 | `src/host/routes.js` 没有 `/api/describe`（29 条 path 全表见 §2，无此项） | **陈旧文档**（路由已改名/删除，验收记录不可复现） |
| D2 | `PROGRESS.md:698`「整本预翻译…（**尚未做 UI 按钮**）」 | `reader.js:799-813` 已实现「全书翻译」按钮并 POST `/api/translate/start` | **文档落后于实现** |
| D3 | `PLAN-V2.md:5`「计划内工作**全部完成**」 | P11-2（±6 预取）未做：`reader.js:237-238` 仍是 `currentPage-1 .. +2`；P11-3（渐进式搜索）未做：`sources.js:219-251` 仍是全量顺序扫描、无进度/取消；P12-4（双页/适高）无实现；P13-1 只做了批量确认，单条重生成与"本次新生成"筛选没有（`panels/terms.js` 全文件无对应控件）；P11-1 审计时未上线（审计中正由另一个 agent 实装，见 D6） | **"全部完成"不成立** |
| D4 | `PLAN-V2.md:148` 缩略图：「Host 新增 `/api/thumb`，以 **40 dpi** 渲染，存 `<cache>/thumb/`」 | 没有 `/api/thumb`；缩略图走 `GET /api/page`，`panels/thumbs.js:20` 请求 **26 dpi**，`docs.js:31` 的桶是 `[26,110,144,198,264,352]`；`PROGRESS.md:539` 后来已改口为 26 dpi | **计划文档未随实现更新**（PROGRESS 已修正，PLAN-V2 没改） |
| D5 | `PROGRESS.md:494` / `PLAN-V2.md:80`「可见页 **±10** 钉住」 | `reader.js:573-587` 钉住的是 `visible` 集合；该集合由 `IntersectionObserver` 的 `rootMargin: 1200px` + `±1` 邻页维护（`reader.js:589-615`），初始只有 `[0,1,2]`，**不存在 ±10 窗口** | 文档数字与实现不符（实现策略本身没问题） |
| D6 | `PLAN-V2.md:216` 新增 `py/render_server.py` 常驻渲染进程 | 审计开始时确实不存在；审计进行中（15:39–15:41）另一 agent 已新增 `py/render_server.py`、`src/host/render.js` 并改 `docs.js`，审计结束后又在 `index.js:54-56` 补了 `renderPool.dispose()`。运行中的 Host 仍是旧的一次性 spawn 路径 | **进行中**，不作为缺陷；等它交付后再按 `PLAN-V2.md:221-224` 的验收项（热态 p50、无进程泄漏、崩溃恢复）复核 |
| D7 | `PLAN-V2.md:261`「批量确认…**带二次确认**」 | `panels/terms.js:98-116` 的 `confirmAll()` 直接 POST，没有确认对话框 | 未实现 |
| D8 | `PLAN-V2.md:278`「`protocol_explain` 的结果里带上**命中的术语（与术语库一致）**」 | `src/host/explain.js:286-289` 的 `terms` 完全来自模型 JSON（`parsed.terms`），从未查询 `TermsService`/术语表 | 未实现（解释里的术语可能与术语库不一致） |
| D9 | `PLAN-V2.md:276` `protocol_terms` 的 op 为 `list/set/export` | `src/host/tools.js:497` 是 `list/lookup/add/generate/confirm`（没有 `set/export`，实现更丰富） | 计划与实现不一致（实现更好，但文档需改） |
| D10 | `PLAN-V2.md:98-101` 测试文件 `tests/regression.cjs`、`tests/run.cjs`、`package.json test: node tests/run.cjs` | 实际是 ESM：`tests/run.mjs` + `tests/{api,bundle,geometry,hooks-order,utils}.test.mjs`，`package.json:36` 为 `node tests/run.mjs` | 计划文档陈旧 |
| D11 | `DETAIL.md:16` Agent 工具只列 4 个（doc/explain/annotations/kb） | `src/host/tools.js:621` 返回 **5** 个（还有 `protocol_terms`，`:482-619`） | 详情页缺第 5 个工具 |
| D12 | `DETAIL.md:14`「换缩放、关掉重开、**换设备**，标注位置都不漂」 | 标注存在文档旁缓存 `annotations.jsonl`（`annotations.js:149`），不跨设备；同文件 `DETAIL.md:51` 自己也写「不跨设备同步」 | 文档内部自相矛盾 |
| D13 | `DETAIL.md:45`「插件已交付，**无待做阶段**」 | `PLAN-V2.md` 里 P11-1/2/3、P12-4、P13-1 尾部仍未交付（见 D3） | 跨文档矛盾 |
| D14 | `PROGRESS.md:453`「生成候选（**每次 40 条**）」；`PROGRESS.md:478/480`「**112 项断言**」「**四套**」；`PROGRESS.md:500/508-514`「**23 个模块**」「reader.js **872** 行」；`PROGRESS.md:598`「`adjacentSectionPage()`…**9 条单测**」 | `src/host/terms.js:35` `GENERATE_BATCH=60`、`panels/terms.js:132` `limit:60`；静态清点 `suite.ok` **122** 个 / `skip` 2 个，`tests/run.mjs:77-88` 实际跑 5 个 JS 套件 + Python；client 模块实际 **28** 个文件，`reader.js` **1,094** 行；生产代码用 `adjacentSectionRow`，测试里 `adjacentSectionPage` 断言 **11** 条（`tests/utils.test.mjs:27-49,77`） | 一系列过时数字 |

**已被实测证实的文档声明（为公平起见列出）**：`PROGRESS.md:303-305` 的 fixture 建库统计（11 章节/11 条款段/3 图）与实测 `kb/status`、`kb/info` 完全一致；`PROGRESS.md:38-39` 的"12 页 fixture、p.1–2 共 16 块"与 `/api/translate/blocks` 的 16 个 block 一致；`PROGRESS.md:530` 的非法正则返回 `bad-regex` 不崩、`PROGRESS.md:380` 的 `/api/{probe,raw,chunk,static,lite}` 路由全部存在且行为符合；P10 的 LRU（sources 2 / models 300）与翻译缓存压缩代码确实存在；P9 的术语流程（seed → generate → confirm → 强制生效）在端点上全部可用。

---

## 8. 风险与建议（按严重级）

### 严重（会崩 / 丢数据 / 安全暴露）

**R1 · 知识库注册表被同内容副本"顶替"，删除时会丢原文档的注册信息（已复现）**
- 证据：`kbId` 只由内容决定：`src/host/kb.js:223`（`sha1(sha256:pages)`）；注册表以 `kbId` 为主键 upsert：`kb.js:288-291`；删除按 `kbId` 整条移除并删目录：`kb.js:296-312`。
- 实测：对 `samples/test-protocol.pdf` 的**字节副本**执行 `POST /api/kb/build` → 返回 `kbId:"e44af17a7bf8"`，与原始 PDF 的 KB 同 id；随后 `POST /api/kb/remove` 成功 → 原文档在 `registry.json` 中的条目消失（临时目录被删，原 KB 目录变成孤儿）。已重新建库恢复。
- 影响：同一份标准从两个路径（拷进工作区、同步盘、符号链接）打开时，后建库者会"劫持"前者的注册记录；删掉副本的 KB 会让原文档显示"没有知识库"，原目录残留但不再被引用。UI 的删除按钮还是一键无确认（`panels/kb.js:149-160`），误触代价放大。
- 建议：`kbId` 加入路径/文档身份（如 `sha1(path+sha256+pages)`）或注册表按 `(sourcePath, sha256)` 复合键；`remove` 前校验该记录是否仍指向当前 `kbDir`；删除加二次确认；对"同内容不同路径"给出明确提示（复用 KB 还是新建）。

**R2 · `/api/raw` 是任意本地文件读取器（且强制标 `application/pdf`）**
- 证据：`src/host/routes.js:569-591` 只做 address 解析 + stat + 流式返回，**没有任何扩展名/内容类型校验**；`:585` 写死 `content-type: application/pdf`。
- 实测：`GET /api/raw?address=<package.json>` → **200、914 B、`application/pdf`**（返回 JSON 内容）；DOCX → 200、37,173 B、同样标 PDF。
- 影响：本机任何能打到 loopback 的页面/进程可读任意用户可读文件（跨域来源已被 `:170-183` 拦截，strict token 默认关闭，因此同源页面/本地进程是主要威胁面）。DOCX 被误标成 PDF 也会让按类型处理的调用方出错。
- 建议：把可服务扩展名限制为 `.pdf`（或 PDF + 明确支持的格式），按扩展名给 content-type，并在 `authMode` 之外给二进制路由加独立开关；如确需 raw 任意文件，改名并限目录。

**R3 · 删除类操作全部"一键无确认"（KB / 标注 / 术语）**
- 证据：KB 删除 `panels/kb.js:149-160` → `remove()`（`:72-79`）直接 POST；标注删除 `reader.js:921-926`、页内注释卡 `components/sheet.js:160-167`；术语删除 `panels/terms.js:294-301`。均无确认、无撤销。
- 影响：KB 删除会 `rm -rf` 目录（`kb.js:303-309` 实测 `directoryRemoved:true`），标注/术语虽为追加日志但 UI 没有恢复入口。
- 建议：KB 删除加确认并展示将删除的路径/大小；标注删除给 3–5 秒撤销（写 `create` 补偿事件即可）；术语删除可保留 candidate 标记而非物理删除。

### 功能失效

**R4 · `authMode: strict` 下 pdf.js 备用路径与诊断上报会 401（静态确认，未运行时验证）**
- 证据：strict 校验在 `routes.js:184-188`；带 token 的请求统一走 `api.js:8-9`；但 `sources.js:167` 的 `fetch(api.rawUrl(address))` 与 `sources.js:68` 的 `/api/chunk` 请求**没有带 `x-pr-token`**（对比 `sources.js:139` 的页图请求是带的）；`diagnostics.js:37-42` 的 `/api/log` 上报也没有 token。
- 影响：开启 strict 后，浏览器渲染模式取原始字节/加载 chunk 会被 401，pdf.js 备用渲染直接失效；客户端错误也无法上报。默认 permissive 不受影响。
- 建议：把 token 头统一收进 `api.fetchJsonUrl`/`api.rawUrl` 使用者，或给 `rawUrl`/`chunk` 增加带头的 fetch 辅助；`/api/log` 同样带 token；补一条 strict 模式的回归测试（当前测试不覆盖）。

**R5 · 搜索面板的 `Aa` / `.*` / `全字` 开关"慢一拍"**
- 证据：`panels/search.js:132-163`：点开关时先 `setState(next)` 紧接着 `void run()`；`run`（`:46-77`）闭包捕获的是**本次 render 的旧** `caseSensitive/regex/wholeWord`。React 尚未重渲染，请求用的是旧标志。
- 影响：点 `.*` 后当次搜索仍按字面量搜（用户以为开关坏了），要再输入一个字符或按 Enter 才生效。
- 建议：`run` 显式接收 `{ query, caseSensitive, regex, wholeWord }` 参数，开关回调传 `next` 值；或把搜索放进 `useEffect` 以状态驱动。

**R6 · Agent 工具 `protocol_doc` 的 `limit` 参数被忽略**
- 证据：`src/host/tools.js:129-131` 把 `limit` 当**第三参数**直接传给 `service.search(doc.cache, query, limit)`，而函数签名是 `search(cacheDir, query, options = {})`（`docs.js:741-744`），`Number(options.limit)` 在 number 上取到 `undefined` → 永远用默认 500/页 60。
- 影响：模型让"最多给 12 条"时仍可能返回最多 500 条命中（渲染时靠 `clip` 截断，token 开销和误导都存在）。
- 建议：改为 `service.search(doc.cache, query, { limit })`，并补单测。

**R7 · `/api/translate/stop` 之后状态是 `partial` + 全部 failed，而不是 `aborted`（实测）**
- 证据：`translate.js:438-459`：`job.finished` 的 `ensure()` 返回后无条件 `job.state = failed.length>0 ? 'partial' : 'done'`，覆盖了 `stop()`（`:479-485`）先写入的 `'aborted'`；模型流在 abort 后可能正常结束（无文本）而不是抛错，于是每块都记为 `missing in model output`。
- 实测：start → 13 ms 后 status 仍 running → stop 返回 `stopped:true` → 17 ms 后 status 变成 `{state:"partial",failed:16,errors:[…missing in model output]}`。
- 影响：任何调用方（未来要加的停止按钮、外部脚本）都会把"用户主动停止"误读为"模型失败"；失败块还会进入 `failed` 计数。
- 建议：`ensure()` 里 abort 时抛 `AbortError`；`job.finished` 先判断 `job.abort.signal.aborted` 再决定 state；`stop()` 后不允许被后续结果覆盖为 partial。

**R8 · 焦点在 `document.body` 时，所有已挂载的阅读器都会响应快捷键**
- 证据：`reader.js:663-665` 的守卫是 `if (root === null || (target !== document.body && !root.contains(target))) return`——`target === body` 被显式放行，于是每个 `ReaderContent` 实例的 window 监听器都会动作。
- 影响：同时打开两个文档标签（若标签面板保持挂载）时，`j/k/n/p/b/t/g` 会同时驱动两个阅读器，与 `PROGRESS.md:583` 的承诺相反。是否真的双挂载取决于宿主行为（未验证）。
- 建议：以"最近一次获得焦点的阅读器"为准（`focusin` 记录 active root），或要求 `root.contains(document.activeElement)`，`body` 时不响应。

**R9 · `/api/raw` 把 DOCX 当 PDF 返回（与 R2 同源，单列便于修复）**
- 证据/实测：`routes.js:584-588` 写死 PDF 类型；DOCX 实测 200 + `application/pdf`。
- 影响：浏览器备用渲染只处理 PDF（`sources.js:295-300` 有 `isPdf` 判断）所以当前不触发实际问题，但 API 语义是错的。
- 建议：按 `extOf(path)` 映射 content-type，非 PDF 直接 415/404。

### 体验缺陷

**R10 · 离开搜索面板后，页面上的命中高亮/当前命中残留**
- 证据：高亮状态在 `reader.js:73-75`（`searchMatches/searchHit`），只由 `SearchPanel` 的 `publish()` 更新（`panels/search.js:33-44`）；面板卸载（`reader.js:963-969`）没有清空回调；`Esc` 分支（`reader.js:676-681`）也只切 `sideView`。
- 影响：搜索完切到目录/标注，页面上仍有一片黄色色带，且"当前命中"橙色高亮还亮着，容易误以为还在搜索态。
- 建议：给 `SearchPanel` 加卸载清理 `onMatches(new Map())`/`onActive(undefined)`；`Esc` 同时清空。

**R11 · 诊断面板永远显示 `⚠ N`：信息类上报被当成错误**
- 证据：`panels/diagnostics.js:57` `errors = clientErrors.filter(entry => entry.kind !== 'stats')`；而客户端把 `props-shape`（`common.js:117`，每次打开阅读器必发一次）、`pdfjs-loaded`（`sources.js:95`）、`renderer-fallback`（`sources.js:319`）、`translate-layout` 等都通过同一个 `/api/log` 上报。实测 `/api/diag` 的 `clientErrors` 里就出现了 `kind:"audit"` 的普通记录。
- 影响：只要打开过阅读器，"信息"面板就会常驻 ⚠；真正的错误被淹没。
- 建议：把上报拆成 `error` / `info` 两类（或给 kind 白名单），面板只统计 `error`；`props-shape` 这类一次性诊断改用 `kind:"stats"`。

**R12 · 术语面板任一动作失败都会清空表格**
- 证据：`panels/terms.js:31-35`：`apply(reply)` 在 `reply.ok !== true` 时 `setState({status:'error', entries:[], stats:undefined, …})`。而 `post()`（`:64-81`）对所有动作都先 `apply`；例如 `generate` 失败（`:716-729` 返回 `ok:false`）或 `merge` 网络错误，整张表瞬间空掉，只剩错误行。
- 影响：审校 260 条术语时一次生成失败就丢失当前视图，需要重新进入面板；与同文件 `:36-37` 注释"不能清空已有行"的意图相反。
- 建议：错误只设置 `message`（新增 `lastError` 字段），保留 `entries`；仅真正的读取失败（reload）才进入 error 态。

**R13 · 知识库面板：轮询副作用 + 错误状态不清理**
- 证据：`panels/kb.js:37-54` 在 `setStatus` 的 **updater 函数内部** `timer = setTimeout(tick, 1200)`（updater 应是纯函数；StrictMode 下会双调用、可能排两个 timer）；`reload()`（`:23-35`）失败只 `setError`，不清 `status`，失败后没有重试入口（按钮只在 ready/absent 分支出现）。
- 影响：建库期间可能出现重复轮询；`/api/kb/list` 偶发失败时面板停在 loading + 错误文本。
- 建议：把"是否继续轮询"放到 `useEffect` 依赖或 ref；错误态给"重试"按钮并清空 error。

**R14 · 错误响应契约不统一**
- 证据：`routes.js:247` 的 `page-out-of-range` 400 响应**没有 `version`**（实测 keys 只有 `ok,code,pages`）；`routes.js:279` 的搜索坏正则返回 `ok:true` + `error`；`routes.js:485-488` 的 `kb/status` 对无法解析的文档返回 `ok:true,status:"unresolved"`，而 `/api/doc|model|annotations` 同类情况返回 `ok:false`；`POST /api/annotations` 返回的 `annotation.status:"ok"` 与同一响应里 `items[].status:"orphaned"`（重锚后）不一致（实测 create 一条不存在的 quote 即可复现）。
- 影响：客户端/Agent 需要为每个路由记不同判据，容易漏判。
- 建议：统一 `{ok:false, code, message, version}` 的错误形状；`kb/status` 用 `ok:false` 或新增 `status:"unresolved"` 时 `ok:false`；`annotation` 字段直接返回重锚后的对象。

**R15 · 两个 lite 路由缺少输入上限**
- 证据：`routes.js:652-668`（`/api/lite/explain`）没有像 `/api/explain`（`:430-433`）那样限制 12,000 字符；`routes.js:643-648`（`/api/lite/translate`）把 blocks 截到 400 条，但没有单块/总字符上限。
- 影响：本地调用方可触发超长 prompt（模型费用与超时），与 Host 路由的既有约束不一致。
- 建议：复用同一个 `TEXT_LIMIT`，对 lite 路径同样返回 `text-too-long`。

**R16 · 标注面板没有加载/错误态**
- 证据：`useAnnotations`（`hooks.js:267-290`）只有 `{items, loaded}`，失败只 `report('annotations')`，`loaded` 在 reader 里也没被使用；`reader.js:886-887` 在 `items.length===0` 时直接显示"还没有标注"。
- 影响：`/api/annotations` 失败（例如缓存目录不可写）时，用户看到的是"没有标注"，会误以为自己的标注丢了。
- 建议：加 `status: loading|ready|error`，面板区分"加载中/加载失败（重试）"与"确实为空"。

### 代码卫生

**R17 · `components/translation.js` 的 TDZ 诊断失败** — `translation.js:33` 在 `rows` 声明（`:51`）前访问它，必然抛错并被 `:44-48` 吞掉；`LAYOUT_REPORTED` 形同虚设。建议把 `rows[0]` 的报告移到 `rows` 构建之后（或直接删掉这次性诊断）。

**R18 · 翻译缓存里"没有 fp 的历史行"永不回收** — `translate.js:206-208` 只丢弃 `fp !== undefined && fp !== fingerprint` 的行；旧版写入的无 `fp` 行既不会命中（新 key 含指纹）也不会被删；与 `:189-191` 注释和 `PLAN-V2.md:59` 冲突。建议 `if (entry.fp === undefined || entry.fp !== fingerprint)` 一并丢弃并重写文件。

**R19 · `terms.js:217` 死分支** — `this.docs.cacheOwners` 从未定义。建议删除该分支或在 `DocService` 里补 `cacheOwners` 映射（后者还能省掉读 `doc.json` 的回退）。

**R20 · `translate.js:126,131` 死参数/无意义表达式** — `resolveModel(agent)` 的 `agent` 未用；`:131` 的三元永远 `undefined`，且与 `:144` 的 `selection` 同名遮蔽。建议删除。

**R21 · `build.mjs:64` 死语句** — `const total = (await import('node:fs/promises')).then ? 0 : 0; void total`。建议删除（或真正统计资产大小）。

**R22 · 未使用导入** — `panels/thumbs.js:9` `sx`、`host/tools.js:12` `isAbsolute`。

**R23 · 未使用样式** — `styles.js:48-52` `S.btn`、`styles.js:53-56` `S.btnActive`。

**R24 · 死/冗余导出** — `rt.js:29` `rtReady`、`address.js:131` `stemOf`、`address.js:143` `defaultCacheRoot`、`utils.js:202` `adjacentSectionPage`（仅测试使用），以及 §6.2 列出的 20+ 个"只在模块内用却导出"的名字。建议按实际使用收紧导出面（也有助于 esbuild 摇树）。

**R25 · `/api/translate/stop` 是"无 UI 的功能"** — 路由存在（`routes.js:345-356`），client 无任何调用，也没有停止按钮；同时 P11-2/整书翻译的长任务只能等或刷页。建议要么接 UI（顺便修 R7），要么在文档里标明仅供外部调用。

**R26 · 若干 `useCallback` 依赖不全** — `reader.js:283-313`（`requestTranslation` 缺 `address`）、`:508-554`（`runExplain` 缺 `source`/`doc.fileName`）、`:475-482`/`:485-493`（缺 `annotationRoute`）。当前挂载模型下多半不触发，但地址/渲染器切换时会拿到旧闭包。建议补依赖或把可变值放进 ref。

---

## 9. 建议的修复顺序

1. **R1 + R3**（数据一致性/误删）：先修 `kbId` 身份与删除确认，避免用户丢知识库注册/目录。
2. **R2 + R9**（本地文件读取面）：给 `/api/raw` 加扩展名与 content-type 限制。
3. **R4**（strict token）：在 strict 模式下把 raw/chunk/log 的请求头补齐，否则该配置不可用。
4. **R5 / R7 / R6**（功能失效）：搜索开关参数化、stop 语义、工具 limit。
5. **R10 / R11 / R12 / R16**（体验）：搜索高亮清理、诊断分类、术语错误态、标注加载态。
6. **R17–R26**（卫生）：一次性清理死代码/死导出/依赖，顺手把 D3/D4/D5/D14 的数字与文档对齐。
7. **D1–D14**（文档）：PROGRESS 补"全书翻译按钮已上线"、删 `/api/describe` 或标注为历史；PLAN-V2 把 P11/P12-4/P13-1 的状态改回"未做"，或补实现；DETAIL 补 `protocol_terms` 并修正"换设备"表述。

---

## 10. 附：本次审计的实测数字

- 路由探测：主脚本 **94 次** + 补充 **18 次** HTTP 调用；`200/304/400/403/404` 均出现；**0 次 500**、**0 次连接失败（无需触发重试）**。
- 路由响应耗时（非 LLM）：0–30 ms；页图冷渲染在并发构建/翻译期间由外部 GUI 请求测到 **2.6–3.3 s**（`/api/diag` 慢请求记录，不能单独归因于本插件，但与 `PROGRESS.md` 的 28–42 ms 热态/400 ms 冷态不构成同场景对比）。
- LLM 路由：选区翻译 **1,056 ms**；结构化解释 **2,259 ms**；SSE 解释 **191 ms / 34 delta**；lite 解释 **1,635 ms**；lite 翻译 **915 ms**；术语生成 **851 ms**；整批翻译 16 块作业在 stop 前未完成（见 R7）。
- fixture KB：构建 **59 ms**，产物 11 个齐全（`index.sqlite` 77,824 B，FTS5 查询 `shall` 命中 10 条 clauses）；与 `PROGRESS.md:303-307` 的 11 章节/11 条款段/3 图一致。
- 标注：create/comment/update/delete/lite 全链路 200；重锚对不存在的 quote 正确标 `orphaned`。
- 术语：merge candidate → generate（proposed 1）→ confirm（1）→ import（1）→ export（写入 `.tmp-audit/fixture-terms-zh.tsv`，149 B）→ remove 全部生效。
