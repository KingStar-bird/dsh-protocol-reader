/**
 * Child-process helper for the Python document tooling.
 *
 * The Python side speaks one JSON object per line on stdout (`{"event": …}`),
 * which keeps progress streaming, structured failures and the final result on
 * one channel without a second protocol or a temp file to poll.
 */
import { spawn } from 'node:child_process'

/**
 * Run a Python script and consume its JSON-lines events.
 * @param options - python executable, script path, arguments, and callbacks.
 * @returns a promise resolving to `{ events, last, stderr }` when the process exits 0.
 */
export function runPythonEvents(options) {
  const {
    python, script, args = [], cwd, env, onEvent, signal, timeoutMs = 15 * 60 * 1000,
  } = options
  const events = []
  const child = spawn(python, [script, ...args], {
    cwd,
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', ...env },
  })

  let stderr = ''
  let buffered = ''
  let settled = false
  let timer

  const emit = (line) => {
    const text = line.trim()
    if (!text) return
    let event
    try {
      event = JSON.parse(text)
    } catch {
      event = { event: 'raw', line: text }
    }
    events.push(event)
    try {
      onEvent?.(event)
    } catch {
      // A listener failure must not break the child's stream.
    }
  }

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffered += chunk
    let index = buffered.indexOf('\n')
    while (index !== -1) {
      emit(buffered.slice(0, index))
      buffered = buffered.slice(index + 1)
      index = buffered.indexOf('\n')
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
    if (stderr.length > 64000) stderr = stderr.slice(-64000)
  })

  const abort = () => {
    if (settled) return
    try {
      child.kill()
    } catch {
      // Already gone.
    }
  }
  if (signal !== undefined) {
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  }

  const result = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      abort()
      reject(new Error(`python timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)
    child.once('error', (error) => {
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (buffered.trim()) emit(buffered)
      if (code !== 0) {
        const failure = events.find(event => event.event === 'error')
        const message = failure?.message ?? stderr.trim().split('\n').slice(-3).join(' ') ?? `exit ${code}`
        reject(new Error(message))
        return
      }
      const last = [...events].reverse().find(event => event.event === 'done' || event.event === 'image' || event.event === 'info')
      resolve({ events, last, stderr })
    })
  })

  return { child, result }
}
