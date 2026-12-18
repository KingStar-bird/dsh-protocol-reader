/**
 * File-address parsing and resolution for the protocol reader.
 *
 * The Client half sends the `dsh-resource://file/…` address it received from the
 * tab record; the Host turns it into a real path. The grammar is duplicated from
 * `@deepseek-ai/dsh-util-workspace-path` because a third-party bundle must not
 * import another Harness package as a module (see docs/research/dsh-capabilities.md).
 */
import { createHash } from 'node:crypto'
import { mkdir, access } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, normalize } from 'node:path'

/** The scheme every file resource address opens with. */
const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'

/**
 * Parse a `dsh-resource://file/…` address.
 * @param address - candidate address.
 * @returns `{ scope, sessionId?, path }`, or `undefined` when it is not a file address.
 */
export function parseFileAddress(address) {
  if (typeof address !== 'string' || !address.startsWith(FILE_ADDRESS_PREFIX)) return undefined
  const end = address.search(/[?#]/)
  const body = address.slice(FILE_ADDRESS_PREFIX.length, end === -1 ? undefined : end)
  const [scope, ...rest] = body.split('/')
  try {
    if (scope === 'session') {
      const [id, ...segments] = rest
      if (!id || segments.length === 0) return undefined
      return { scope, sessionId: decodeURIComponent(id), path: segments.map(decodeURIComponent).join('/') }
    }
    if (scope === 'absolute') {
      const unc = rest[0] === '' && rest.length > 1
      const segments = (unc ? rest.slice(1) : rest).map(decodeURIComponent)
      if (segments.length === 0 || segments[0] === '') return undefined
      if (unc) return { scope, path: `//${segments.join('/')}` }
      return { scope, path: /^[A-Za-z]:$/.test(segments[0]) ? segments.join('/') : `/${segments.join('/')}` }
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Resolve the workspace root the Host holds for one Session.
 * @param ctx - plugin context owning the optional `agents` and `workingDirectory` services.
 * @param sessionId - the Session named by a file address.
 * @returns the working directory, or `undefined` when the Session is not live.
 */
export async function workingRootOf(ctx, sessionId) {
  const agents = ctx.get('agents')
  const workingDirectory = ctx.get('workingDirectory')
  if (agents === undefined || workingDirectory === undefined || typeof sessionId !== 'string') return undefined
  const agent = agents.get(sessionId)
  if (agent === undefined) return undefined
  try {
    return await workingDirectory.ensure(agent)
  } catch {
    return undefined
  }
}

/**
 * Resolve one file address to an absolute Host path.
 * @param ctx - plugin context.
 * @param address - a `dsh-resource://file/…` address.
 * @returns resolution facts; `ok` is false with a `reason` when it cannot resolve.
 */
export async function resolveAddress(ctx, address) {
  const parts = parseFileAddress(address)
  if (parts === undefined) return { address, ok: false, reason: 'not-a-file-address' }
  if (parts.scope === 'absolute') {
    return { address, ok: true, scope: parts.scope, path: parts.path, resolvedPath: normalize(parts.path), via: 'absolute' }
  }
  const root = await workingRootOf(ctx, parts.sessionId)
  if (root === undefined) {
    return { address, ok: false, scope: parts.scope, sessionId: parts.sessionId, path: parts.path, reason: 'session-not-live' }
  }
  const resolvedPath = isAbsolute(parts.path) ? normalize(parts.path) : normalize(join(root, parts.path))
  return { address, ok: true, scope: parts.scope, sessionId: parts.sessionId, path: parts.path, root, resolvedPath, via: 'session' }
}

/**
 * Cache directory for one document, preferring the document's own directory (so
 * the knowledge base travels with the file) and falling back to a user cache when
 * that directory is not writable.
 * @param resolvedPath - absolute path of the source PDF/DOCX.
 * @param cacheRoot - optional explicit root from configuration.
 * @returns the cache directory (not yet created) and how it was chosen.
 */
export function cacheDirOf(resolvedPath, cacheRoot) {
  const key = createHash('sha1').update(resolvedPath).digest('hex').slice(0, 10)
  if (typeof cacheRoot === 'string' && cacheRoot.trim() !== '') {
    return { dir: join(cacheRoot, key), via: 'config' }
  }
  return { dir: join(dirname(resolvedPath), '.protocol-reader', key), via: 'beside-document' }
}

/**
 * Fallback cache directory when the preferred one cannot be created.
 * @param resolvedPath - absolute path of the source document.
 * @returns a per-user cache directory.
 */
export function fallbackCacheDirOf(resolvedPath) {
  const key = createHash('sha1').update(resolvedPath).digest('hex').slice(0, 10)
  return join(tmpdir(), 'dsh-protocol-reader', key)
}

/**
 * Create a cache directory, falling back when the preferred location is not writable.
 * @param preferred - first choice.
 * @param resolvedPath - source document path, used to derive the fallback.
 * @returns the created directory and how it was chosen.
 */
export async function ensureCacheDir(preferred, resolvedPath) {
  try {
    await mkdir(preferred.dir, { recursive: true })
    await access(preferred.dir, fsConstants.W_OK)
    return preferred
  } catch {
    const dir = fallbackCacheDirOf(resolvedPath)
    await mkdir(dir, { recursive: true })
    return { dir, via: 'temp-fallback' }
  }
}

/** Basename without extension: the reader's default tab title fallback. */
export function stemOf(path) {
  const name = basename(path)
  const ext = extname(name)
  return ext ? name.slice(0, -ext.length) : name
}

/** Lowercase extension including the dot, or an empty string. */
export function extOf(path) {
  return extname(path).toLowerCase()
}

/** A readable default location for user-level state (unused when the document directory works). */
export function defaultCacheRoot() {
  return join(homedir(), '.dsh', 'protocol-reader', 'cache')
}
