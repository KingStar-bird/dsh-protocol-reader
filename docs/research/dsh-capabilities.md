# DSH 扩展点核实笔记（本机实测）

> 记录时间：2026-12-08。本文件只记录**本次核实过**的事实，每条给出证据来源（包名 + 文件路径 / 运行结果）。
> 用途：实现阶段不必重复考古。未核实项在文末单列，实现前必须再验。

## 0. 运行环境事实

| 项 | 值 | 证据 |
|---|---|---|
| DSH 版本 | 0.2.2-rc.5 | `app.asar/dsh/node_modules/@deepseek-ai/dsh-base/package.json` |
| 形态 | 打包版 Desktop（asar 内），无源码 checkout | 环境变量 `DSH_INSTALL_DIR=...\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh` |
| Profile | `desktop`，目录 `C:\Users\xiaojinxing\.dsh\profiles\desktop` | `$env:DSH_PROFILE` |
| 已装 bundle | `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`（其余全部是 installation 内置、未安装） | profile `package.json` → `dsh.profile.bundles` |
| Profile patch | 只覆盖了 ui-chat / ui-theme / llm-pi-ai / agent-default-model | profile `cordis.patch.yml` |
| 默认模型 | `bitintelgence` / `deepseek-v4.1-flash`，contextWindow 300000，maxTokens 384000，reasoningEffort=**max** | 同上 |
| 可用模型池 | 同一 provider 下还有 deepseek-v4-pro(1M)、GLM-5.3(1M)、kimi-k3(1M)、qwen3.8-max 等 16 个 | 同上 |
| Python | 3.12.10 `C:\Users\xiaojinxing\AppData\Local\Programs\Python\Python312\python.exe` | `python -V` |
| PyMuPDF | **1.25.2 已安装**（`import fitz` 成功） | `python -c "import fitz"` |
| Node | v24.20.0（PATH 可用；`npm.ps1` 被执行策略拦住，用 `npm.cmd`／`node` 直接跑） | `node -v` |
| Web GUI | `http://127.0.0.1:61078`（loopback，同源可用相对路径 fetch） | runtime context |
| asar 读取 | 原生 rg/cat 不能穿透 asar；`read` 工具可以；Node 以 `ELECTRON_RUN_AS_NODE=1` + `Start-Process` 读可（见 `.tmp/asar.js`） | 实测 |
| LibreOffice | 系统未装独立 soffice，但 dsh 内置 `libreoffice-kit` / `libreoffice-kit-win32-x64` 包 | 包目录存在 |

## 1. 插件包的两种半边

### 1.1 包形态（Host half）

`package.json` 最小形态（来自 `dsh-doc` skill 模板 `templates/decoration/package.json`）：

```json
{
  "name": "@local/<id>", "version": "1.0.0", "private": true, "type": "module",
  "exports": { ".": "./index.js", "./client": "./client.js",
               "./locale/*.json": "./locale/*.json", "./icon": "./icon.svg" },
  "files": ["index.js", "client.js", "cordis.patch.yml", "locale/*.json", "docs", "icon.svg"],
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "immediately": true, "inject": ["<owner package ids>"] }
  }
}
```

- `index.js` 导出 `export function apply(ctx, config)`（可选 `export const inject = [...]`、`export const Config`），或默认导出一个 Service class。
- `cordis.patch.yml` 用 `- insert: [{ id, name, config }]` 插入自己的行。
- 安装：`plugin_manager` `install_bundle`（本会话权限为 full access，可直接做）。**替换已装包需要重启 DSH** 才加载新 JS 代。HMR 只对 `pnpm run dev:web` 开发态有效。

### 1.2 Client half 的加载协议（关键，非 ESM）

Client 产物不是 ESM 模块，而是一段 **classic script**，执行时往全局注册工厂：

```js
window.__ModuleLoader__.load({
  id: '@local/<pkg>',
  factory(require) {
    const React = require('react');            // seed 模块表
    // require.asset(ref) -> URL ; require.async('./client.xxx.js') -> 包内懒加载 chunk
    return { inject: ['slots'], apply(ctx) { /* ... */ } };
  },
});
```

证据：`dsh-client-modules/src/client/system.ts`
- `register()`：`id` 归一化后入表；`chunk` 必须是 `/^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/`，即**包内可以自带懒加载 chunk**（内置 PDF 预览就是 `client.pdf.js`）。
- `makeRequire()`：`require(spec)` 先查 seed（平台模块表），再查已 materialize 的包，否则抛错（错误信息会点名 "build-time externals drift"）。
- `require.async('./client.pdf.js')` 走 `importChunk`，按 `row.url` 推导同源 URL → **我们的重客户端代码可以拆成 chunk 懒加载**。
- 工厂内注入 `<style>` 会被自动收编归该插件所有（HMR 记账），所以样式可以直接用 `<style>` + `styles.insert`。

`dsh-cordis-client-runner/README.md` 明确：`host.call()` 只属于**动态 Cordis 包**（`cordis_define` 那条路），不是安装态插件的桥。安装态插件 client 半是普通页面脚本，**浏览器全局（fetch/WebSocket）可用**。

> 结论：安装态插件的 Client↔Host 桥 = 自己注册 HTTP 路由（见 §3.1），或写 typert `@Remote`（需要生成式 schema，第三方手写成本高，不建议）。

## 2. Client 侧扩展点（本项目会用到）

### 2.1 右侧栏（阅读器的容器）— `@deepseek-ai/dsh-client-ui-sidebar-right`

来源：该包 `README.md` + `src/client/index.ts` + `src/client/tab-registry.ts`。

**服务（client Context 上的名字）**
- `ctx.sidebarRight` — 导航/布局控制器
- `ctx.sidebarRightTabs` — tab 类型注册表

**第一步：注册一个 tab 类型（静态声明）**

```ts
ctx.sidebarRightTabs.register({
  id: '@local/dsh-protocol-reader',        // 实现身份，唯一；也是 body 注册的 key
  kind: 'protocol-reader',                 // 类型判别符；openTab 用它
  patterns: ['dsh-resource://file/**'],    // 资源型地址的 glob；page 型不写
  priority: 'extension',                   // extension > builtin > fallback（默认 extension）
  canOpen: (addr) => /\.(pdf|docx)$/i.test(addr),
  title: (addr) => decodeURIComponent(addr.split('/').pop() ?? '文档'),
  guide: [{ id: 'open', order: 10, title: () => '协议阅读器', description: () => '打开 PDF/DOCX 精读' }],
  keepMounted: true,
}) // 返回 disposer，必须包在 ctx.effect 里
```

**第二步：注册 body（keyed slot）**

```ts
ctx.slots.register({ name: 'sidebar.right.pane.tab', key: '<上面的 id>' }, ReaderBody)
// body 内 const { sidebar, panel, tab } = useTabInfo()
//   tab 含 record 字段 + visible/navigation/signal/actions
```

**优先级/接管规则**（tab-registry.ts）：
- 同一 `kind` 最多一个 `builtin` + 一个 `extension`，`extension` 在用时算「生效」，builtin 被「遮蔽」；其他冲突直接 throw。
- `candidates(address)` 排序：band → 命中 pattern 长度 → 注册顺序；`canOpen` 能否决。
- ⚠️ **不要复用内置预览的 `kind: 'text'`**：遮蔽是按 kind 的，用同一个 kind 会让所有 .md/.txt 也走我们的 body。用独立 kind + `canOpen` 限定扩展名最安全。

**控制器方法（`ctx.sidebarRight`）**
- `openResource(address, opts?)` / `openTab(kind, opts?)` — 打开；opts 含 `params`、`replaceTab`、`paneId`、`preferNewPane`、`revealIfOpened`、`destination:'sidebar'|'float'`
- `close(tabId)` / `hide(tabId)` / `active()` / `isExpanded()` / `toggleExpanded()` / `toggleFullscreen(target)`
- 布局操作：`focus(tabId)` / `split(paneId?)` / `float(tabId, rect?)` / `dock(paneId)`
- 地址形态：`dsh-resource://file/...`（由 session 的 filesystem 解析）

**布局能力（决定 UI 形态）**
- 右侧栏支持 **两个水平 dock pane**（分割比例 20%–80%），以及独立的 **floating panel**（可拖出、有 rect）。
- 主列（对话）与右侧栏是并排的 → 「左边原文 / 右边 AI 对话」天然成立。
- 右侧栏内部再 split 成两栏 → 「原文 | 译文」或「原文 | 标注列表」也可以在宿主层实现（不必自己写分栏）。
- 面板宽度不足 768px 时自动 fullscreen。

### 2.2 内置文档预览（可参考/可复用/可避开）

来源：`dsh-client-ui-sidebar-documentpreview/README.md` + `package.json`。

- 类型 id `@deepseek-ai/dsh-client-ui-sidebar-documentpreview`，kind `text`，band `fallback`。
- 文档实现注册：`ctx.documentPreviews.register({ id, extensions, binaryExtensions?, priority, title, loading, wrap?, sourceLines? })`，body 注册在 keyed slot `sidebar.right.tab.document`（key = id）。
- `loading` 三态：`'text-pages'`（分页文本）、`'bytes-complete'`（整文件字节，PDF/图片/表格用）、`'renderer'`（body 自己取内容，Office 转换用）。
- body 拿到：`resourceAddress`、`content`、`wrap`、`scrollportRef`、`addResource`、`setResources`、`useTabInfo`、`useResource`。
- **PDF 渲染用 `pdfjs-dist 6.3.289`，作为包子 chunk `lib/client.pdf.js`**；正文选择用 pdf.js 官方 `TextLayerBuilder`（`TextLayer`），页面 canvas 上限 16,777,216 px。
- Office（.docx/.doc/.ppt/.pptx）→ Host `office-kit` 用 LibreOffice 转 PDF → 复用同一 PDF body（`sidebar.right.tab.document.office.pdf` 子 slot）。
- 头/尾扩展位：`sidebar.right.tab.document.actions`（header 工具栏，带 `absolutePath` 业主 prop）、`.unpreviewable`（不支持时的空态位）、`.action`（工具栏 reload 前）。
- 打开地址的会话 API 示例：`ctx.sidebarRight.openResource(address, { params: { line } })`（内置预览自己就是这么被打开的）。

> 可选轻量路线：**只注册一个 document 实现**接管 `.pdf`（band `extension` 优先），仍沿用内置 tab 外壳（标题/路径/工具栏/reload/文件监听），我们自己只写 body。代价：拿不到「两个 tab 并排显示两份内容」的直接控制，需在 body 内自己分栏。

### 2.3 其他相关 slot

- `conversation.chat.node`（keyed，按 `ChatNodeKind`）+ `tool.call.toolview`（keyed，按工具名）→ 给自定义工具渲染卡片/按钮。
- `sidebar.right.pane.tab.title`（keyed，同 id）→ 自定义 tab 标题（带图标）。
- `sidebar.right.tab.menu.item`（list）→ tab 右键菜单加项。
- `conversation.session.header.corner`、`shell.overlay`、`contextMenu.content`/`icon` → 通用位置。
- `conversation.chat.text-interaction`（keyed，已占用 `quote`）→ 对话区内文本手势（**不要**依赖它做阅读器内选区）。

## 3. Host 侧扩展点（本项目会用到）

### 3.1 自定义 HTTP 路由 — `@deepseek-ai/dsh-host-webserver`

来源：`dsh-host-webserver/src/index.ts`。

```ts
ctx.webServer.register({
  kind: 'prefix',                       // 'exact' | 'prefix'
  path: '/protocol-reader',             // 绝对路径、无尾斜杠；重复注册同 (kind,path) 会 throw
  handler(req, res) { /* 自己拥有完整响应生命周期，可长连接/流式/写二进制 */ },
})
// 或 { resource: async (request: Request, peer?) => Response }（只答 GET/HEAD）
```

- 监听地址来自 `webserver` 行 config（本机是 `127.0.0.1:61078`，loopback）→ 页面可与**同源相对路径** fetch。
- 注意：HTTP 进来的请求**没有 Peer、不校验 cookie**；只有 loopback 可达，但本机任意进程也能打。→ 建议用 `tapIndex` 往 index.html 注入一次性 token，路由校验 `x-pr-token`。
- 支持 gzip（config 可选）；SSE 不被 gzip 干扰（filter 排除 `text/event-stream`）。

### 3.2 LLM — `ctx.llm`

来源：`cordis_inspect_query(host, Service, 'llm')`。

```ts
const prepared = await ctx.llm.prepareCall({ provider, model, reasoningEffort? , temperature?, maxTokens? })
for await (const chunk of prepared.stream({ messages, system, signal })) { /* text-delta / finish / usage */ }
// 或直接 ctx.llm.stream({ provider, model, messages, system, signal })
```

- 模型默认值：`ctx.agentDefaultModel.currentSelection()`（本机 = bitintelgence/deepseek-v4.1-flash）。
- 流式 chunk：`text-delta` / `reasoning-delta` / `usage` / `finish`。
- **`translator` 服务当前未挂载**：`@deepseek-ai/dsh-experimental-translator` 属于未安装的 `dsh-experimental-cot-translation-bundle`。所以翻译要走自己的 `ctx.llm` 调用（好处：可控术语表/批量/JSON 输出）。

### 3.3 文档转换 — `ctx.officeKit`

来源：服务目录 `key: officeKit`。

- `convert / convertTo / renderImages / recalculate`，`@Remote render(...): Promise<RenderedDocumentBytes>`，`outputDirectory`。
- 用途：**DOCX → PDF**（走内置 LibreOffice），拿到 PDF 字节后进我们统一的 PDF 管线。
- 未核实：`convertTo` 的请求/返回具体形状、是否支持指定目标格式（PDF）。

### 3.4 工具注册 — `ctx.tools`

来源：服务目录 `key: tools`；`dsh-doc/references/practices.md`。

```ts
ctx.tools.register({
  name: 'protocol_kb_build',
  description: '…',
  parameters: { /* JSON Schema */ },
  async execute(input, ctx) { /* 返回结果内容块 */ },
})
```

- 相关机制：`ctx.tools.guard()` 可否决；`ctx.tools.restrict()` 裁剪；`tools/pre-execute` 可返回 `ask`。
- 工具结果渲染：`tool.call.toolview` slot 按工具名 keyed。

### 3.5 其他

| 需要 | 服务 | 关键签名/备注 |
|---|---|---|
| 读写工作区文件（KB/标注） | `ctx.fs` | `readText/readBytes/writeText/listDir/stat/watch`；写操作可带 `sandboxPolicy` |
| 起 python 子进程 | `ctx.subprocess` | `spawn(spec): SubprocessHandle`、`resolveExecutable`、`terminalEnvironment` |
| 会话数据 | `ctx.sessions` / `ctx.sessionProjections` | 投影单元 `apply(state,event)` 纯同步；`stateOf()` |
| 提示词注入 | `ctx.systemPrompt` | `section({...})` / `context(...)`；工具说明只写一次 |
| 插件配置 | 导出 `Config`（schemastery） | 在 `cordis.patch.yml` 里改，用户 patch 层可跨版本保留 |
| 技能注册 | `ctx.skills.register()` | ⚠️ 本 profile **`tool-skill` 行是 disabled**，模型无法调用 skill 工具 → 不要指望 skill 承载使用说明，用 `systemPrompt.section()` |
| 持久化（备选） | `ctx.storageDomain.open(spec)` | 若不想写工作区文件可用；但写文件更透明、可被 Agent 读 |

## 4. 对「协议文献阅读器」的直接结论

1. **UI 落点成立**：注册一个 `priority:'extension'` 的 tab 类型接管 `.pdf`/`.docx`，body 渲染在右侧栏；主列仍是对话 → 满足「一屏原文 / 一屏 AI」。
2. **两个独立 pane 由宿主提供**：`ctx.sidebarRight.split()`，最多两栏；需要「原文 | 译文」时可以靠宿主分栏（两个 tab），也可以在一个 body 内自绘左右分栏（更同步、更省心）。**建议单 tab 内自绘**，便于段落级滚动同步。
3. **Client↔Host 用自定义 HTTP 路由**（同源 fetch），不碰 typert `@Remote` 生成链。
4. **PDF 的两条技术路线都可行**：内置 pdf.js（Apache-2.0）已证明可用，但它在别人的包里、不能 require；自带 pdf.js 需打进我们自己的 chunk。另一条是 **Host 用 PyMuPDF 渲染页图 + 自己出词框/文本层**（本机 PyMuPDF 已装，且知识库管线本来就要这份模型）。
5. **DOCX 有现成转换**（officeKit → PDF），不要自己写 docx 版式引擎。
6. **翻译/解释只能自己接 `ctx.llm`**（translator 服务未装），但模型上下文 300k/1M，批处理很宽裕。

## 5. 实现阶段实测补充（2026-12-08）

以下都是写插件时**实测**得到的结论，替换/confirmed 了前文的推测项。

### 5.1 已解决的前「未核实项」

| # | 结论 | 证据 |
|---|---|---|
| 1 | 安装态 client 半的 `fetch('/protocol-reader/...')` **可用**，且自定义 HTTP 前缀**不受** `/` 的 401 鉴权影响（`webServer` 直接匹配到我们的 prefix 路由） | `GET /protocol-reader/api/ping` 从 pwsh 返回 200；从页面同源亦用相对路径 |
| 2 | tab body 拿地址：`props.hooks.tabInfo().tab.navigation.address`（= 记录里的 `contentId`） | `sidebar-right/src/client/tab-info.ts` + `contract/slots.ts` 注释 |
| 3 | 地址语法确认：`dsh-resource://file/session/<sid>/<path>`（相对 session 工作区或绝对）与 `dsh-resource://file/absolute/<C:/x/y>`，分段 URI 编码、`:` 保留 | `dsh-util-workspace-path/src/file-address.ts` 全文 |
| 4 | **seed 模块表**（client factory 的 `require` 可解析）：`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`zod`、`@tanstack/react-virtual`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-dockkit` | `dsh-web-frontend/dist/assets/index-*.js` 里 `function qJ(){return{react:…}}` |
| 7 | 主题 token 一律用 `var(--dsw-alias-*, 兜底值)`：即使 token 名不对也只是降级，不会崩 | 本项目全部样式均如此，实测正常 |

### 5.2 新发现（对后续阶段重要）

1. **`export const inject = [...]` 在安装态 bundle 上不生效**（激活报 `cannot get property "webServer" without inject`）。
   必须用 `ctx.inject(['webServer'], (c) => { … })`。`dsh-web-app` 自己是 `export { apply, inject }` 形式可用，说明这是安装路径的差异，不深究，统一用 `ctx.inject`。
2. **插件热重载不需要重启 DSH**：`plugin_manager set_bundle {enabled:false}` → `{enabled:true}` 会重新导入 Host 模块（`index.js` 改动生效）并同步 client 图（`client.js` 改动生效）。实测：改 index.js 后 ping 的 version 从 `0.1.0` 变 `0.2.0`。
3. **`ctx.agents.get(sessionId)` + `ctx.workingDirectory.ensure(agent)`** 是把 `session/<sid>/<path>` 地址解析成真实路径的正确方式（`dsh-tool-fs/src/session-cwd.ts` 同法）；absolute 作用域不需要 Session。
4. **请求合并很值**：PyMuPDF 单页渲染 ~400 ms 里大头是进程冷启动 + 打开 PDF；把 4 个并发 `/api/page` 合并成一次 python 调用后，4 页总耗时降到 34 ms（缓存命中）/ 520 ms（全部未缓存）。
5. **`pages_clean` 并发读搜索**：1981 页全量扫描用 24 并发 `readFile` 是 **135 ms**；顺序 `await` 是 **25 s**（差 180 倍）。检索时务必并发。
6. **页图体积**：612×792 pt @144 dpi PNG ≈ 235 KB；PNG 比 JPG q88（260 KB）更小，WebP q82 只有 135 KB 但编码 378 ms → 现阶段保留 PNG，靠磁盘缓存与三档 DPI 控制。
7. `ctx.webServer.tapIndex` 注入的 `window.__PROTOCOL_READER__` 无法从命令行验证（index 需要 `connection.authenticatedUrl` 的凭据才 200），因此 P1 的接口鉴权用「Origin 校验 + 可选 token」而不是强制 token。

