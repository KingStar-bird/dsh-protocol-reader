/**
 * Host half of the protocol reader.
 *
 * Wiring only: the services (document model, translation, annotations,
 * explanation), the HTTP prefix with a per-boot token, the agent-facing tools,
 * and the prompt section that explains the workflow. Feature code lives under
 * `src/host/` and grows phase by phase (see docs/PLAN.md).
 *
 * Services are built once in this module and every capability is registered in
 * its own injection, so a profile missing one service (no web server, no tool
 * registry, no prompt assembly) loses only that capability instead of failing
 * the whole plugin.
 */
import { randomUUID } from 'node:crypto'

import { AnnotationStore } from './src/host/annotations.js'
import { DocService } from './src/host/docs.js'
import { ExplainService } from './src/host/explain.js'
import { KbService } from './src/host/kb.js'
import { createRouter } from './src/host/routes.js'
import { TermsService } from './src/host/terms.js'
import { createToolDefinitions, WORKFLOW_SECTION } from './src/host/tools.js'
import { TranslateService } from './src/host/translate.js'

/** Liveness/version reported to the page. */
const VERSION = '0.9.0'
/** Every HTTP route this plugin owns lives under this prefix. */
const PREFIX = '/protocol-reader'

/**
 * Cordis plugin body.
 * @param root - plugin context.
 * @param config - row configuration: `pythonPath`, `cacheRoot`, `authMode`,
 *   `translateModel`, `translateReasoningEffort`, `explainModel`, `glossaryPath`.
 */
export function apply(root, config = {}) {
  const token = randomUUID()
  const strict = config.authMode === 'strict'

  const translate = new TranslateService(root, config)
  const docs = new DocService(root, config, translate, undefined)
  docs.annotations = new AnnotationStore(root, docs)
  docs.explain = new ExplainService(root, config, docs)
  docs.kb = new KbService(root, config, docs)
  // The term base is per document and feeds translation, so both services need
  // the same instance: translation reads the confirmed terms it holds.
  const terms = new TermsService(root, config, docs, docs.kb)
  docs.terms = terms
  translate.terms = terms

  // The persistent renderer outlives individual requests by design, so it has to
  // be shut down explicitly: a hot reload would otherwise leave orphaned Python
  // processes holding every document it had opened.
  root.effect(() => () => {
    docs.renderPool.dispose().catch(() => undefined)
  }, 'protocol-reader: render processes')

  root.inject(['webServer'], (ctx) => {
    const handler = createRouter(docs, { version: VERSION, token, config })

    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler(req, res) {
        handler(req, res).catch((error) => {
          ctx.logger?.warn?.(error instanceof Error ? error : new Error(String(error)))
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, code: 'internal' }))
          } else {
            res.destroy()
          }
        })
      },
    }), 'protocol-reader: http routes')

    // The token is advisory by default: it is injected for defence in depth, and
    // `authMode: strict` turns it into a requirement.
    ctx.effect(() => ctx.webServer.tapIndex((html) => {
      const boot = `<script>window.__PROTOCOL_READER__=${JSON.stringify({ token, version: VERSION })}</script>`
      return html.includes('</head>') ? html.replace('</head>', `${boot}</head>`) : `${boot}${html}`
    }), 'protocol-reader: page token')

    ctx.logger?.info?.(`protocol-reader ${VERSION} mounted at ${PREFIX} (${strict ? 'strict' : 'permissive'} auth)`)
  })

  // The tool registry is agent-scoped in this harness: a global registration on
  // the plugin's own context is not visible to a model step. Tools are therefore
  // registered into each agent's scope as it is created, and removed with it.
  const registerTools = (scopeCtx) => {
    const tools = scopeCtx.get('tools')
    if (tools === undefined) return
    for (const definition of createToolDefinitions(docs, config)) {
      scopeCtx.effect(() => tools.register(definition), `protocol-reader: tool ${definition.name}`)
    }
  }

  const tools = root.get('tools')
  if (tools !== undefined) {
    root.effect(() => {
      const disposers = createToolDefinitions(docs, config).map(definition => tools.register(definition))
      return () => { for (const dispose of disposers) dispose() }
    }, 'protocol-reader: agent tools')
  }
  root.effect(() => root.on('agent/created', ({ agent }) => {
    registerTools(agent.ctx)
  }), 'protocol-reader: per-agent tools')

  root.inject(['systemPrompt'], (ctx) => {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'protocol-reader',
      order: 620,
      text: WORKFLOW_SECTION,
    }), 'protocol-reader: prompt section')
  })
}
