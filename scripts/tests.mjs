#!/usr/bin/env node
/**
 * Integration tests for the Orchestrator bundle.
 *
 * Two layers, both dependency-free:
 *
 * 1. **Host** — the real `index.js` is mounted against a fake Cordis context
 *    whose services are stubs, and driven through its HTTP handler. This covers
 *    workspace resolution (live Session, session catalog, mounted hint), the
 *    per-workspace right-pane state including persistence across a restart, and
 *    the shared tool/turn loop: onboarding's tool-first prompt, automatic
 *    continuation of preamble-only stops on onboarding and typed turns (including
 *    mid-turn narration after a tool round), the raised round budget, clean
 *    cross-round text joining, seamless stitching of `length`/`max-tokens`
 *    continuations, long-answer preservation, the tool result round-trip, and the
 *    cases that must not continue.
 * 2. **Client controller** — the real `client.js` is loaded through a
 *    `window.__ModuleLoader__` stub and `apply()` is run against a fake sidebar
 *    controller. No React render happens; this tests the watcher that restores
 *    or hides the pane on Session and workspace switches, the explicit-close
 *    handler, the mount marker, automatic onboarding of a fresh thread, and the
 *    circular running spinner across streaming, idle, and Stop.
 *
 * Run with `npm test`, or as part of `npm run check`.
 */
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, resolve as resolvePath } from 'node:path'

const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []

/**
 * Run one named check.
 * @param name - what is being proven.
 * @param fn - the assertion body.
 */
async function test(name, fn) {
  try {
    await fn()
    process.stdout.write(`  ok   ${name}\n`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    failures.push(`${name}: ${message}`)
    process.stdout.write(` fail  ${name} — ${message}\n`)
  }
}

/** Assert a condition. */
function assert(condition, message) {
  if (!condition) throw new Error(message)
}

/* ---------------------------------------------------------------- harness -- */

/**
 * Mount the Host half against a fake context.
 * @param services - stub services by name.
 * @returns the HTTP handler plus request/send helpers.
 */
async function mountHost(services, options = {}) {
  const mod = await import(`${pathToFileURL(join(ROOT, 'index.js')).href}${options.cacheBust ?? ''}`)
  let route
  const ctx = {
    logger: () => ({ warn() {}, info() {}, error() {}, debug() {} }),
    effect(fn) { const dispose = fn(); return () => dispose?.() },
    get: name => (name === 'llm' ? options.llm : services[name]),
    webServer: { register(value) { route = value; return () => {} } },
  }
  mod.apply(ctx, options.config ?? {})
  assert(route?.handler !== undefined, 'the host route was not registered')

  const post = (body) => new Promise((resolve) => {
    const req = new EventEmitter()
    req.method = 'POST'
    req.url = '/orchestrator'
    const chunks = []
    const res = {
      headersSent: false,
      writableEnded: false,
      status: 0,
      headers: {},
      writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
      write(chunk) { chunks.push(String(chunk)); return true },
      end(chunk) {
        if (chunk) chunks.push(String(chunk))
        this.writableEnded = true
        const text = chunks.join('').trim()
        if (text.startsWith('{') && !text.includes('\n')) {
          resolve({ status: this.status, json: JSON.parse(text) })
          return
        }
        resolve({ status: this.status, frames: text.split('\n').filter(Boolean).map(line => JSON.parse(line)) })
      },
      on() {},
    }
    route.handler(req, res)
    setTimeout(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    }, 2)
  })
  return { post }
}

/* -------------------------------------------------------------- host tests -- */

const home = await mkdtemp(join(tmpdir(), 'orch-tests-'))
const dshHome = join(home, '.dsh')
const projects = join(home, 'Documents')
const projectA = join(projects, 'alpha')
const projectB = join(projects, 'beta')
await mkdir(projectA, { recursive: true })
await mkdir(projectB, { recursive: true })
process.env.DSH_HOME = dshHome

const dispatch = { created: [], prompts: [] }
const activeSessions = []
const titles = new Map()
const imageSaves = []
const live = new Map()
const pressures = new Map()
const services = {
  sessions: { get: id => live.get(id), list: () => [] },
  tokenMeter: { contextPressure: session => pressures.get(session.id) ?? {} },
  sessionController: {
    async list() {
      return { items: activeSessions.slice() }
    },
    async create(request) {
      dispatch.created.push(request)
      return { sessionId: `session-new-${dispatch.created.length}` }
    },
    async prompt(request) {
      dispatch.prompts.push(request)
      return { accepted: true }
    },
  },
  sessionTitle: {
    get: session => (titles.has(session.id) ? { title: titles.get(session.id) } : undefined),
  },
  agentDefaultModel: { currentSelection: () => ({ provider: 'demo', model: 'demo-1' }) },
  workspaceRegistry: {
    list: () => [
      { id: 'ws-alpha', path: realpathSync(projectA), title: 'alpha' },
      { id: 'ws-beta', path: realpathSync(projectB), title: 'beta' },
    ],
  },
  attachments: {
    async saveImage({ data, mediaType, name }) {
      imageSaves.push({ bytes: data.length, mediaType, name })
      return { attachmentId: `img-${imageSaves.length}`, mediaType, bytes: data.length, width: 1, height: 1, name }
    },
  },
  // Only the catalog knows these Sessions yet, exactly like a cold launch.
  sessionQuery: {
    listSessions: async () => [
      { header: { id: 'session-a1', cwd: projectA, createdAt: 1 }, live: false, persisted: true },
      { header: { id: 'session-a2', cwd: projectA, createdAt: 2 }, live: false, persisted: true },
      { header: { id: 'session-b1', cwd: projectB, createdAt: 3 }, live: false, persisted: true },
    ],
  },
}

const host = await mountHost(services)

await test('cold start resolves an already-open workspace from the catalog', async () => {
  const { json } = await host.post({ op: 'bootstrap', sessionId: 'session-a1' })
  assert(json.ok === true, `bootstrap failed: ${json.error}`)
  assert(json.workspace?.path === realpathSync(projectA), `unexpected workspace: ${JSON.stringify(json.workspace)}`)
  assert(json.workspaceThread !== null, 'the workspace thread was not opened')
})

await test('state.get behaves like bootstrap', async () => {
  const { json } = await host.post({ op: 'state.get', sessionId: 'session-a1' })
  assert(json.ok === true, 'state.get failed')
  assert(json.workspace?.path === realpathSync(projectA), 'state.get resolved no workspace')
})

await test('the mounted-session hint resolves when the tab has no session id', async () => {
  const { json } = await host.post({ op: 'bootstrap', sessionId: '', activeSessionId: 'session-a1' })
  assert(json.workspace?.path === realpathSync(projectA), 'the hint did not resolve the workspace')
})

await test('an unknown session resolves nothing', async () => {
  const { json } = await host.post({ op: 'bootstrap', sessionId: 'session-missing' })
  assert(json.workspace === null, 'an unknown session produced a workspace')
})

await test('an unseen workspace defaults the pane to closed', async () => {
  const { json } = await host.post({ op: 'workspaceState', sessionId: 'session-a1' })
  assert(json.ok === true, 'workspaceState failed')
  assert(json.open === false, 'a never-opened workspace should be closed')
  assert(json.workspaceId === realpathSync(projectA), 'workspaceState reported the wrong workspace')
})

await test('opening the pane records the workspace as open', async () => {
  const { json } = await host.post({ op: 'workspaceOpen', sessionId: 'session-a1', open: true })
  assert(json.ok === true, `workspaceOpen failed: ${json.error}`)
  assert(json.open === true, 'the write did not report open')
})

await test('a second session in the same workspace keeps it open', async () => {
  const { json } = await host.post({ op: 'workspaceState', sessionId: 'session-a2' })
  assert(json.open === true, 'a same-workspace session lost the open state')
  assert(json.workspaceId === realpathSync(projectA), 'the two sessions resolved different workspaces')
})

await test('another workspace stays closed', async () => {
  const { json } = await host.post({ op: 'workspaceState', sessionId: 'session-b1' })
  assert(json.open === false, 'an unrelated workspace inherited the open state')
})

await test('the pane state survives a restart', async () => {
  const second = await mountHost(services, { cacheBust: '?restart=1' })
  const { json } = await second.post({ op: 'workspaceState', sessionId: 'session-a1' })
  assert(json.open === true, 'the open state did not survive a fresh store load')
  const stored = JSON.parse(await readFile(join(dshHome, 'orchestrator', 'threads.v1.json'), 'utf8'))
  assert(stored.workspaceOpenState?.[realpathSync(projectA)] === true, 'workspaceOpenState was not persisted')
})

await test('an explicit close turns it back off and persists', async () => {
  const { json } = await host.post({ op: 'workspaceOpen', sessionId: 'session-a1', open: false })
  assert(json.open === false, 'the close write did not report closed')
  const read = await host.post({ op: 'workspaceState', sessionId: 'session-a2' })
  assert(read.json.open === false, 'the close did not persist for the whole workspace')
  const stored = JSON.parse(await readFile(join(dshHome, 'orchestrator', 'threads.v1.json'), 'utf8'))
  assert(stored.workspaceOpenState?.[realpathSync(projectA)] === false, 'the closed state was not written')
})

await test('the thread store keeps threads and workspace state side by side', async () => {
  const stored = JSON.parse(await readFile(join(dshHome, 'orchestrator', 'threads.v1.json'), 'utf8'))
  assert(stored.version === 2, 'the store generation changed unexpectedly')
  assert(typeof stored.threads === 'object', 'threads are missing from the store')
  assert(typeof stored.workspaceOpenState === 'object', 'workspaceOpenState is missing from the store')
})

/* --------------------------------------------------------- dispatch -- */

/**
 * Make one Session live with a chosen context reading.
 * @param sessionId - Session to materialize.
 * @param percent - how full its window is, or undefined for an unmeasurable one.
 */
function liveSession(sessionId, percent) {
  live.set(sessionId, { id: sessionId, header: { id: sessionId, cwd: projectA } })
  if (percent === undefined) pressures.delete(sessionId)
  else pressures.set(sessionId, { pressureTokens: percent * 1_000, contextWindow: 100_000 })
}

await test('state.get exposes the active session context percentage', async () => {
  liveSession('session-a1', 59)
  const { json } = await host.post({ op: 'state.get', sessionId: 'session-a1' })
  assert(json.sessionContext?.percent === 59, `unexpected context reading: ${JSON.stringify(json.sessionContext)}`)
  assert(json.sessionContext?.contextWindow === 100_000, 'the context window was not reported')
  assert(json.contextThreshold === 70, `unexpected threshold: ${json.contextThreshold}`)
})

await test('below the threshold the prompt stays in the current session', async () => {
  liveSession('session-a1', 59)
  dispatch.created.length = 0
  dispatch.prompts.length = 0
  const { json } = await host.post({ op: 'dispatch', sessionId: 'session-a1', text: 'fix the bug' })
  assert(json.ok === true, `dispatch failed: ${json.error}`)
  assert(json.routedTo === 'existing', `routed to ${json.routedTo}`)
  assert(json.sessionId === 'session-a1', 'the current session was not the target')
  assert(json.contextPercent === 59, `unexpected context percent: ${json.contextPercent}`)
  assert(/below/.test(json.reason ?? ''), `reason did not explain the routing: ${json.reason}`)
  assert(dispatch.created.length === 0, 'a new session was created below the threshold')
  assert(dispatch.prompts.at(-1)?.sessionId === 'session-a1', 'the prompt did not reach the current session')
})

await test('at or above the threshold a fresh session in the workspace receives the prompt', async () => {
  liveSession('session-a1', 82)
  dispatch.created.length = 0
  dispatch.prompts.length = 0
  const { json } = await host.post({ op: 'dispatch', sessionId: 'session-a1', text: 'fix the bug' })
  assert(json.ok === true, `dispatch failed: ${json.error}`)
  assert(json.routedTo === 'new', `routed to ${json.routedTo}`)
  assert(json.previousSessionId === 'session-a1', 'the original session was not reported')
  assert(json.sessionId === 'session-new-1', `unexpected new session: ${json.sessionId}`)
  assert(json.contextPercent === 82, `unexpected context percent: ${json.contextPercent}`)
  assert(/threshold/.test(json.reason ?? ''), `reason did not mention the threshold: ${json.reason}`)
  assert(dispatch.created[0]?.workspaceId === 'ws-alpha', 'the new session did not join the workspace')
  assert(dispatch.prompts.at(-1)?.sessionId === 'session-new-1', 'the prompt did not reach the new session')
})

await test('newSession: false keeps a full session in place', async () => {
  liveSession('session-a1', 91)
  dispatch.created.length = 0
  dispatch.prompts.length = 0
  const { json } = await host.post({ op: 'dispatch', sessionId: 'session-a1', text: 'stay here', newSession: false })
  assert(json.routedTo === 'existing', `an explicit override was ignored: ${json.routedTo}`)
  assert(json.sessionId === 'session-a1', 'the forced target was not the current session')
  assert(dispatch.created.length === 0, 'a session was created despite the override')
})

await test('newSession: true starts fresh even when the context is nearly empty', async () => {
  liveSession('session-a1', 5)
  dispatch.created.length = 0
  dispatch.prompts.length = 0
  const { json } = await host.post({ op: 'dispatch', sessionId: 'session-a1', text: 'start over', newSession: true })
  assert(json.routedTo === 'new', `an explicit override was ignored: ${json.routedTo}`)
  assert(json.sessionId === 'session-new-1', 'the forced new session was not the target')
  assert(dispatch.created.length === 1, 'no session was created for the override')
})

await test('an unknown context routes to a fresh session', async () => {
  liveSession('session-a1', undefined)
  dispatch.created.length = 0
  dispatch.prompts.length = 0
  const { json } = await host.post({ op: 'dispatch', sessionId: 'session-a1', text: 'unknown usage' })
  assert(json.routedTo === 'new', `unknown usage routed to ${json.routedTo}`)
  assert(json.contextPercent === null, 'unknown usage reported a percentage')
  assert(/unknown/.test(json.reason ?? ''), `reason did not say why: ${json.reason}`)
})

await test('without a workspace the prompt cannot be moved to a new session', async () => {
  dispatch.created.length = 0
  dispatch.prompts.length = 0
  const { json } = await host.post({ op: 'dispatch', sessionId: 'session-nowhere', text: 'no workspace here' })
  assert(json.routedTo === 'existing', `routed to ${json.routedTo}`)
  assert(dispatch.created.length === 0, 'a session was created without a workspace')
  assert(dispatch.prompts.at(-1)?.sessionId === 'session-nowhere', 'the prompt was not delivered to the named session')
})

await test('the threshold is configurable', async () => {
  const strict = await mountHost(services, { cacheBust: '?threshold=50', config: { contextThreshold: 50 } })
  liveSession('session-a2', 59)
  dispatch.created.length = 0
  const { json } = await strict.post({ op: 'dispatch', sessionId: 'session-a2', text: 'strict threshold' })
  assert(json.threshold === 50, `the configured threshold was not applied: ${json.threshold}`)
  assert(json.routedTo === 'new', 'a lower threshold did not force a fresh session')
})

/* ---------------------------------------------------- approved dispatch -- */

await test('bootstrap reports the worker session the approval names', async () => {
  liveSession('session-a1', 40)
  titles.set('session-a1', 'Fix image attachments')
  const { json } = await host.post({ op: 'bootstrap', sessionId: 'session-a1' })
  assert(json.worker?.id === 'session-a1', `unexpected worker: ${JSON.stringify(json.worker)}`)
  assert(json.worker?.title === 'Fix image attachments', 'the worker title is missing from bootstrap')
})

await test('dispatch_prompt refuses an empty prompt before touching any session', async () => {
  dispatch.prompts.length = 0
  const { status, json } = await host.post({
    op: 'dispatch_prompt',
    workspaceId: 'ws-alpha',
    promptText: '   ',
    target: 'active',
  })
  assert(status === 400, `expected HTTP 400, saw ${status}`)
  assert(json.ok === false, 'an empty prompt was accepted')
  assert(/empty prompt/.test(json.error ?? ''), `unexpected refusal: ${json.error}`)
  assert(dispatch.prompts.length === 0, 'an empty prompt reached a session')
})

await test('dispatch_prompt refuses an unknown target', async () => {
  const { status, json } = await host.post({
    op: 'dispatch_prompt',
    workspaceId: 'ws-alpha',
    promptText: 'do the work',
    target: 'somewhere',
  })
  assert(status === 400, `expected HTTP 400, saw ${status}`)
  assert(/target/.test(json.error ?? ''), `unexpected refusal: ${json.error}`)
})

await test('dispatch_prompt requires a workspace that belongs to the panel', async () => {
  dispatch.prompts.length = 0
  const unknown = await host.post({
    op: 'dispatch_prompt',
    workspaceId: 'not-a-workspace',
    promptText: 'do the work',
    target: 'active',
    sessionId: 'session-a1',
  })
  assert(unknown.status === 400, `an unknown workspace was accepted: ${unknown.status}`)
  assert(/workspaceId/.test(unknown.json.error ?? ''), `unexpected refusal: ${unknown.json.error}`)

  liveSession('session-a1', 40)
  const foreign = await host.post({
    op: 'dispatch_prompt',
    workspaceId: 'ws-beta',
    promptText: 'do the work',
    target: 'active',
    sessionId: 'session-a1',
  })
  assert(foreign.status === 400, `a foreign workspace was accepted: ${foreign.status}`)
  assert(/selected workspace/.test(foreign.json.error ?? ''), `unexpected refusal: ${foreign.json.error}`)
  assert(dispatch.prompts.length === 0, 'a refused prompt reached a session')
})

await test('dispatch_prompt routes to the on-screen worker session', async () => {
  liveSession('session-a1', 40)
  titles.set('session-a1', 'Fix image attachments')
  activeSessions.length = 0
  activeSessions.push(
    { sessionId: 'session-a2', cwd: realpathSync(projectA), updatedAt: 9 },
    { sessionId: 'session-a1', cwd: realpathSync(projectA), updatedAt: 1 },
  )
  dispatch.created.length = 0
  dispatch.prompts.length = 0
  const { json } = await host.post({
    op: 'dispatch_prompt',
    workspaceId: 'ws-alpha',
    promptText: '  Implement the approved plan.  ',
    target: 'active',
    sessionId: 'session-a1',
  })
  assert(json.ok === true, `dispatch_prompt failed: ${json.error}`)
  assert(json.sessionId === 'session-a1', `routed to ${json.sessionId}`)
  assert(json.sessionTitle === 'Fix image attachments', `unexpected title: ${json.sessionTitle}`)
  assert(json.created === false, 'an existing session should not be reported as new')
  assert(dispatch.created.length === 0, 'a session was created despite an active worker')
  assert(dispatch.prompts.at(-1)?.sessionId === 'session-a1', 'the prompt did not reach the on-screen worker')
  assert(dispatch.prompts.at(-1)?.content?.[0]?.text === 'Implement the approved plan.', 'the prompt was not trimmed')
  assert(json.workspaceId === realpathSync(projectA), 'the response lost the workspace')
})

await test('dispatch_prompt falls back to the most recently active workspace session', async () => {
  liveSession('session-a2', 10)
  activeSessions.length = 0
  activeSessions.push(
    { sessionId: 'session-a2', cwd: realpathSync(projectA), updatedAt: 9 },
    { sessionId: 'session-a1', cwd: realpathSync(projectA), updatedAt: 1 },
  )
  titles.set('session-a2', 'Recent worker')
  dispatch.created.length = 0
  dispatch.prompts.length = 0
  const { json } = await host.post({
    op: 'dispatch_prompt',
    workspaceId: realpathSync(projectA),
    promptText: 'Continue from the latest session.',
    target: 'active',
  })
  assert(json.ok === true, `dispatch_prompt failed: ${json.error}`)
  assert(json.sessionId === 'session-a2', `the active session list was not consulted: ${json.sessionId}`)
  assert(json.sessionTitle === 'Recent worker', `unexpected title: ${json.sessionTitle}`)
  assert(dispatch.created.length === 0, 'a session was created while activity existed')
  assert(dispatch.prompts.at(-1)?.sessionId === 'session-a2', 'the prompt missed the active session')
})

await test('dispatch_prompt creates a session when the workspace has none active', async () => {
  activeSessions.length = 0
  dispatch.created.length = 0
  dispatch.prompts.length = 0
  const { json } = await host.post({
    op: 'dispatch_prompt',
    workspaceId: 'ws-alpha',
    promptText: 'Start this workspace from scratch.',
    target: 'active',
  })
  assert(json.ok === true, `dispatch_prompt failed: ${json.error}`)
  assert(json.created === true, 'a fallback session was not reported as created')
  assert(json.sessionId === 'session-new-1', `unexpected session: ${json.sessionId}`)
  assert(dispatch.created[0]?.workspaceId === 'ws-alpha', 'the new session did not join the workspace')
  assert(json.sessionTitle === 'alpha', `the fallback title should name the workspace: ${json.sessionTitle}`)
  assert(dispatch.prompts.at(-1)?.sessionId === 'session-new-1', 'the prompt missed the new session')
})

await test('target new starts a fresh session even when an active worker exists', async () => {
  activeSessions.length = 0
  activeSessions.push({ sessionId: 'session-a1', cwd: realpathSync(projectA), updatedAt: 5 })
  dispatch.created.length = 0
  dispatch.prompts.length = 0
  const { json } = await host.post({
    op: 'dispatch_prompt',
    workspaceId: 'ws-alpha',
    promptText: 'Begin in a clean window.',
    target: 'new',
    sessionId: 'session-a1',
  })
  assert(json.ok === true, `dispatch_prompt failed: ${json.error}`)
  assert(json.created === true, 'target new reused the active session')
  assert(json.sessionId === 'session-new-1', `unexpected session: ${json.sessionId}`)
  assert(dispatch.created.length === 1, 'no session was created for target new')
  assert(dispatch.prompts.at(-1)?.sessionId === 'session-new-1', 'the prompt missed the fresh session')
})

/* -------------------------------------------------------- attachments -- */

const attachmentRequests = []
const attachmentLlm = {
  listProviders: () => [{ id: 'demo', name: 'Demo' }],
  listModels: async () => [{ id: 'demo-1', name: 'Demo One' }],
  stream: async function* (options) {
    attachmentRequests.push(options)
    yield { type: 'text-delta', index: 0, text: 'I can see the files.' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}
const attachHost = await mountHost(services, { cacheBust: '?attachments=1', llm: attachmentLlm })
const attachBoot = await attachHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
const attachThread = attachBoot.json.workspaceThread.id
const attachmentsDir = join(dshHome, 'orchestrator', 'attachments')

const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
const textBytes = Buffer.from('hello from the attached notes\nsecond line\n', 'utf8')

await test('a message with mixed attachments persists them and shows them to the model', async () => {
  imageSaves.length = 0
  attachmentRequests.length = 0
  const { frames } = await attachHost.post({
    op: 'send',
    threadId: attachThread,
    text: 'summarize these',
    sessionId: 'session-a1',
    attachments: [
      { name: 'screenshot.png', mimeType: 'image/png', dataUrl: `data:image/png;base64,${pngBytes.toString('base64')}` },
      { name: 'notes.txt', mimeType: 'text/plain', data: textBytes.toString('base64') },
    ],
  })
  assert(Array.isArray(frames) === true, 'send did not stream')
  const done = frames.find(frame => frame.type === 'done')
  assert(done !== undefined, `send failed: ${JSON.stringify(frames.at(-1))}`)

  const userMessage = done.thread.messages.find(message => message.role === 'user' && message.attachments !== undefined)
  assert(userMessage !== undefined, 'the user message kept no attachments')
  assert(userMessage.attachments.length === 2, `expected two attachments, saw ${userMessage.attachments.length}`)
  const image = userMessage.attachments.find(item => item.isImage === true)
  const file = userMessage.attachments.find(item => item.isImage === false)
  assert(image !== undefined && image.dataUrl.startsWith('data:image/png;base64,'), 'the image kept no thumbnail')
  assert(file !== undefined && file.name === 'notes.txt', 'the text attachment is missing')
  assert(imageSaves.length === 1 && imageSaves[0].mediaType === 'image/png', 'the image was not registered for the model')

  for (const item of userMessage.attachments) {
    assert(item.path.startsWith(attachmentsDir), `attachment escaped the plugin store: ${item.path}`)
    const stat = await import('node:fs/promises').then(fs => fs.stat(item.path))
    assert(stat.isFile(), `attachment file missing: ${item.path}`)
  }

  const request = attachmentRequests.at(-1)
  const lastMessage = request.messages.at(-1)
  const textBlock = lastMessage.content.find(block => block.type === 'text')
  const imageBlock = lastMessage.content.find(block => block.type === 'image')
  assert(textBlock.text.includes('hello from the attached notes'), 'the text attachment was not inlined')
  assert(textBlock.text.includes('screenshot.png'), 'the image was not described')
  assert(imageBlock !== undefined && imageBlock.attachment.attachmentId === 'img-1', 'the image block was not attached')
  assert(imageBlock.attachment.mediaType === 'image/png', 'the image block lost its media type')

  const stored = JSON.parse(await readFile(join(dshHome, 'orchestrator', 'threads.v1.json'), 'utf8'))
  const storedThread = Object.values(stored.threads).find(thread => thread.id === attachThread)
  assert(storedThread !== undefined, 'the attachment thread was not written to threads.v1.json')
  const storedUser = [...storedThread.messages].reverse().find(message => message.role === 'user' && message.attachments)
  assert(storedUser !== undefined, 'the user attachment message was not persisted')
  assert(storedUser.attachments.some(item => item.dataUrl?.startsWith('data:image/png;base64,')),
    'the persisted user message kept no image preview')
})

await test('an image can be sent without text and still reaches the model as text plus image', async () => {
  imageSaves.length = 0
  attachmentRequests.length = 0
  const { frames } = await attachHost.post({
    op: 'send',
    threadId: attachThread,
    text: '',
    sessionId: 'session-a1',
    attachments: [{ name: 'only.png', mimeType: 'image/png', dataUrl: `data:image/png;base64,${pngBytes.toString('base64')}` }],
  })
  const done = frames.find(frame => frame.type === 'done')
  assert(done !== undefined, `the image-only send failed: ${JSON.stringify(frames.at(-1))}`)
  const userMessage = [...done.thread.messages].reverse().find(message => message.role === 'user')
  assert(userMessage.text === 'See the attached files.', `unexpected image-only text: ${userMessage.text}`)
  assert(userMessage.attachments?.length === 1, 'the image-only message kept no attachment')

  const request = attachmentRequests.at(-1)
  const content = request.messages.at(-1).content
  assert(content[0]?.type === 'text', 'the multimodal request does not start with a text part')
  assert(content.some(block => block.type === 'image' && block.attachment?.attachmentId === 'img-1'),
    'the image-only prompt reached the model without an image block')
})

await test('attachments are optional and absent by default', async () => {
  const { frames } = await attachHost.post({ op: 'send', threadId: attachThread, text: 'no files', sessionId: 'session-a1' })
  const done = frames.find(frame => frame.type === 'done')
  const userMessage = [...done.thread.messages].reverse().find(message => message.role === 'user')
  assert(userMessage.attachments === undefined, 'a message without files recorded attachments')
})

await test('a short typed answer is not mistaken for a stalled preamble', async () => {
  attachmentRequests.length = 0
  const { frames } = await attachHost.post({ op: 'send', threadId: attachThread, text: 'can you see them?', sessionId: 'session-a1' })
  assert(attachmentRequests.length === 1, `a short answer was retried, saw ${attachmentRequests.length} requests`)
  assert(frames.every(frame => frame.type !== 'retry'), 'a short real answer produced a retry frame')
  assert(frames.some(frame => frame.type === 'done'), 'the short answer did not complete')
})

await test('oversized and malformed attachments are refused', async () => {
  const huge = Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64')
  const tooBig = await attachHost.post({
    op: 'send',
    threadId: attachThread,
    text: 'too big',
    sessionId: 'session-a1',
    attachments: [{ name: 'huge.bin', mimeType: 'application/octet-stream', data: huge }],
  })
  assert(tooBig.json?.ok === false, 'an oversized attachment was accepted')
  assert(/larger than/.test(tooBig.json.error), `unexpected refusal: ${tooBig.json.error}`)
})

await test('a handoff forwards the attachment paths', async () => {
  const userMessage = (await attachHost.post({ op: 'bootstrap', sessionId: 'session-a1' }))
  assert(userMessage.json.ok === true, 'bootstrap failed')
  const saved = imageSaves.length
  assert(saved > 0, 'no image was saved earlier')
  dispatch.prompts.length = 0
  const { json } = await attachHost.post({
    op: 'dispatch',
    sessionId: 'session-a1',
    text: 'implement the plan',
    newSession: false,
    attachments: [
      { name: 'notes.txt', mimeType: 'text/plain', size: 12, path: join(attachmentsDir, 'att-notes.txt') },
      { name: 'outside.txt', mimeType: 'text/plain', size: 12, path: '/etc/passwd' },
    ],
  })
  assert(json.ok === true, `dispatch failed: ${json.error}`)
  const prompt = dispatch.prompts.at(-1)?.content?.[0]?.text ?? ''
  assert(prompt.includes('implement the plan'), 'the prompt text was lost')
  assert(prompt.includes(join(attachmentsDir, 'att-notes.txt')), 'the attachment path was not forwarded')
  assert(prompt.includes('/etc/passwd') === false, 'a path outside the plugin store was forwarded')
})

/* ------------------------------------------------------- clear thread -- */

await test('two large screenshots are stored together and both reach the model', async () => {
  const first = Buffer.alloc(882 * 1024, 0x41)
  const second = Buffer.alloc(1024 * 1024, 0x42)
  attachmentRequests.length = 0
  const { frames } = await attachHost.post({
    op: 'send',
    threadId: attachThread,
    text: 'compare these two screenshots',
    sessionId: 'session-a1',
    attachments: [
      { name: 'first-shot.png', mimeType: 'image/png', dataUrl: `data:image/png;base64,${first.toString('base64')}` },
      { name: 'second-shot.png', mimeType: 'image/png', dataUrl: `data:image/png;base64,${second.toString('base64')}` },
    ],
  })
  const done = frames.find(frame => frame.type === 'done')
  assert(done !== undefined, `the two-screenshot send failed: ${JSON.stringify(frames.at(-1))}`)
  const userMessage = [...done.thread.messages].reverse()
    .find(message => message.role === 'user' && Array.isArray(message.attachments) && message.attachments.length === 2)
  assert(userMessage !== undefined, 'the two screenshots were not stored on one user message')
  const sizes = userMessage.attachments.map(attachment => attachment.size)
  assert(sizes.includes(882 * 1024), `the first screenshot lost its size: ${sizes.join(',')}`)
  assert(sizes.includes(1024 * 1024), `the second screenshot lost its size: ${sizes.join(',')}`)
  for (const attachment of userMessage.attachments) {
    assert(typeof attachment.dataUrl === 'string' && attachment.dataUrl.startsWith('data:image/png;base64,'),
      `${attachment.name} has no preview data URL`)
    assert(attachment.dataUrl.length > 1_000_000, `${attachment.name} preview is suspiciously short`)
    const stored = await import('node:fs/promises').then(fs => fs.stat(attachment.path))
    assert(stored.size === attachment.size, `${attachment.name} was written with the wrong length`)
  }

  const request = attachmentRequests.at(-1)
  const images = request.messages.at(-1).content.filter(block => block.type === 'image')
  assert(images.length === 2, `the model request carried ${images.length} image blocks`)
  assert(images.every(block => typeof block.attachment?.attachmentId === 'string'),
    'an image block lost its durable attachment reference')
})

await test('an empty attachment is refused with the filename that failed', async () => {
  attachmentRequests.length = 0
  const emptyUrl = await attachHost.post({
    op: 'send',
    threadId: attachThread,
    text: 'empty image',
    sessionId: 'session-a1',
    attachments: [{ name: 'second-shot.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,' }],
  })
  assert(emptyUrl.json?.ok === false, 'a data URL with no payload was accepted')
  assert(/second-shot\.png/.test(emptyUrl.json.error ?? ''), `the refusal did not name the file: ${emptyUrl.json.error}`)
  assert(/empty/.test(emptyUrl.json.error ?? ''), `the refusal did not say the file was empty: ${emptyUrl.json.error}`)

  const emptyData = await attachHost.post({
    op: 'send',
    threadId: attachThread,
    text: 'empty file',
    sessionId: 'session-a1',
    attachments: [{ name: 'blank.txt', mimeType: 'text/plain', data: '' }],
  })
  assert(emptyData.json?.ok === false, 'an empty data field was accepted')
  assert(/blank\.txt/.test(emptyData.json.error ?? ''), `the refusal did not name the file: ${emptyData.json.error}`)
  assert(attachmentRequests.length === 0, 'a refused attachment still started a model request')
})

await test('the host accepts raw base64 and a data URL in either field', async () => {
  attachmentRequests.length = 0
  const textBytes = Buffer.from('field mismatch should still work', 'utf8')
  const { frames } = await attachHost.post({
    op: 'send',
    threadId: attachThread,
    text: 'normalize the fields',
    sessionId: 'session-a1',
    attachments: [
      // A data URL in `data` and raw base64 in `dataUrl`.
      { name: 'moved.png', mimeType: 'image/png', data: `data:image/png;base64,${pngBytes.toString('base64')}` },
      { name: 'raw.txt', mimeType: 'text/plain', dataUrl: textBytes.toString('base64') },
    ],
  })
  const done = frames.find(frame => frame.type === 'done')
  assert(done !== undefined, `the mixed-field send failed: ${JSON.stringify(frames.at(-1))}`)
  const userMessage = [...done.thread.messages].reverse()
    .find(message => message.role === 'user' && Array.isArray(message.attachments) && message.attachments.length === 2)
  assert(userMessage !== undefined, 'the mixed-field attachments were not stored')
  const moved = userMessage.attachments.find(attachment => attachment.name === 'moved.png')
  const raw = userMessage.attachments.find(attachment => attachment.name === 'raw.txt')
  assert(moved?.size === pngBytes.length, `the data-URL field lost its bytes: ${moved?.size}`)
  assert(raw?.size === textBytes.length, `the raw-base64 field lost its bytes: ${raw?.size}`)
})

await test('clear thread empties one thread and keeps the pane state and workspaces', async () => {
  const clearHome = join(home, 'clear-store')
  const attachments = join(clearHome, 'orchestrator', 'attachments')
  await mkdir(attachments, { recursive: true })
  const keepPath = join(attachments, 'att-keep.txt')
  const dropPath = join(attachments, 'att-drop.txt')
  await writeFile(keepPath, 'kept\n')
  await writeFile(dropPath, 'dropped\n')
  const threadRecord = (id, cwd, messages) => ({
    id,
    mode: 'workspace',
    title: id,
    workspacePath: cwd,
    workspaceName: 'alpha',
    provider: 'demo',
    model: 'demo-1',
    routingSessionId: 'session-x',
    summary: 'old summary',
    messages,
    createdAt: 1,
    updatedAt: 2,
  })
  await writeFile(join(clearHome, 'orchestrator', 'threads.v1.json'), JSON.stringify({
    version: 1,
    threads: {
      'th-drop': threadRecord('th-drop', realpathSync(projectA), [
        { id: 'u1', role: 'user', text: 'old question', at: 1, attachments: [{ id: 'a1', name: 'drop.txt', mimeType: 'text/plain', size: 8, path: dropPath }] },
        { id: 'a1', role: 'assistant', text: 'old answer', at: 2 },
      ]),
      'th-keep': threadRecord('th-keep', realpathSync(projectB), [
        { id: 'u2', role: 'user', text: 'other question', at: 1 },
      ]),
    },
    settings: { pinned: true },
    workspaceOpenState: { [realpathSync(projectA)]: true, [realpathSync(projectB)]: false },
  }))

  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = clearHome
  try {
    const clearHost = await mountHost(services, { cacheBust: '?clear=1' })
    const { json } = await clearHost.post({ op: 'thread.clear', threadId: 'th-drop' })
    assert(json.ok === true, `clear failed: ${json.error}`)
    assert(json.cleared === 2, `expected two messages cleared, saw ${json.cleared}`)
    assert(json.thread.messages.length === 0, 'the thread still holds messages')
    assert(json.thread.summary === '', 'the summary survived the clear')

    const stored = JSON.parse(await readFile(join(clearHome, 'orchestrator', 'threads.v1.json'), 'utf8'))
    assert(stored.threads['th-drop'].messages.length === 0, 'the cleared thread was not persisted')
    assert(stored.threads['th-keep'].messages.length === 1, 'another thread was cleared too')
    assert(stored.threads['th-keep'].summary === 'old summary', 'another thread lost its summary')
    assert(stored.workspaceOpenState[realpathSync(projectA)] === true, 'workspaceOpenState was lost')
    assert(stored.workspaceOpenState[realpathSync(projectB)] === false, 'workspaceOpenState was rewritten')
    assert(stored.settings.pinned === true, 'settings were lost')

    let removed = false
    try {
      await readFile(dropPath)
    } catch {
      removed = true
    }
    assert(removed === true, 'the cleared message attachment was not deleted')
    await readFile(keepPath)
  } finally {
    process.env.DSH_HOME = previousHome
  }
})

/* ------------------------------------------------------- onboarding -- */

const onboardingBriefing = [
  '## Overview',
  'The demo project is a small workspace used by the integration tests.',
  '',
  '## Structure',
  '- README.md — the only project file.',
  '',
  '## Entry points',
  '- README.md — start here.',
  '',
  '## How to run',
  '- `npm test` runs the checks.',
  '',
  '## Next step',
  'Add the first source file.',
].join('\n')
const onboardingPreamble = 'Sure — let me take a look at the project.'

/** A fake model that stalls on a preamble the first time and then briefs. */
function preambleLlm(requests) {
  return {
    listProviders: () => [{ id: 'demo', name: 'Demo' }],
    listModels: async () => [{ id: 'demo-1', name: 'Demo One' }],
    stream: async function* (options) {
      requests.push(options)
      if (requests.length === 1) {
        yield { type: 'text-delta', index: 0, text: onboardingPreamble }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield { type: 'text-delta', index: 0, text: onboardingBriefing }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

await writeFile(join(projectA, 'README.md'), '# alpha\n\nThe test workspace.\n')
await writeFile(join(projectA, 'AGENTS.md'), '# Agent rules\n\nFollow the workspace rules.\n')
await writeFile(join(projectA, 'PROJECT_STATE.md'), `# Project state\n\n${'Section line.\n'.repeat(120)}`)
const onboardHome = join(home, 'onboard-store')
await mkdir(onboardHome, { recursive: true })
const previousOnboardHome = process.env.DSH_HOME
process.env.DSH_HOME = onboardHome
try {
  const requests = []
  const onboardHost = await mountHost(services, { cacheBust: '?onboarding=1', llm: preambleLlm(requests) })
  const boot = await onboardHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
  assert(boot.json.ok === true, `bootstrap failed: ${boot.json.error}`)
  const threadId = boot.json.workspaceThread.id
  assert(boot.json.workspaceThread.messages.length === 0, 'a fresh thread already had messages')

  await test('onboarding tells the model to call file-reading tools before writing', async () => {
    requests.length = 0
    const { frames } = await onboardHost.post({ op: 'onboarding', threadId, sessionId: 'session-a1' })
    const retry = frames.find(frame => frame.type === 'retry')
    assert(retry !== undefined, 'the stalled onboarding turn was not continued')
    assert(retry.reason === 'onboarding-preamble', `unexpected retry reason: ${retry.reason}`)
    assert(requests.length === 2, `expected a continued turn, saw ${requests.length} model requests`)

    const first = requests[0]
    assert(first.system.includes('ONBOARDING TURN'), 'the system prompt carried no onboarding directive')
    assert(/file-reading tools/i.test(first.system), 'the system prompt did not name the file-reading tools')
    const instruction = first.messages
      .filter(message => message.role === 'user')
      .map(message => message.content?.find(block => block.type === 'text')?.text ?? '')
      .find(text => text.includes('PROCEDURE')) ?? ''
    assert(/first response MUST contain tool calls/i.test(instruction), 'the onboarding prompt does not require an immediate tool call')
    assert(/Never answer with a preamble/i.test(instruction), 'the onboarding prompt does not forbid a preamble-only stop')
    assert(/read the manifest/i.test(instruction), 'the onboarding prompt does not require reading files')

    const done = frames.find(frame => frame.type === 'done')
    assert(done !== undefined, `the continued onboarding turn failed: ${JSON.stringify(frames.at(-1))}`)
    const assistant = done.thread.messages.at(-1)
    assert(assistant.role === 'assistant', 'the onboarding answer was not stored')
    assert(assistant.text.startsWith('## Overview'), `the preamble was not replaced: ${assistant.text.slice(0, 60)}`)
    assert(assistant.text.includes('## Next step'), 'the briefing is missing its closing section')
    assert(assistant.text.includes(onboardingPreamble) === false, 'the preamble survived into the final answer')
    const storedUser = done.thread.messages.find(message => message.role === 'user')
    assert(storedUser?.source === 'onboarding', 'the opening user line was not marked as onboarding')
  })

  await test('onboarding refuses an Idea thread and a thread that already has messages', async () => {
    const idea = await onboardHost.post({ op: 'createIdea', title: 'Idea' })
    const ideaDenied = await onboardHost.post({ op: 'onboarding', threadId: idea.json.thread.id, sessionId: 'session-a1' })
    assert(ideaDenied.status === 400, `an Idea thread accepted onboarding: HTTP ${ideaDenied.status}`)

    const again = await onboardHost.post({ op: 'onboarding', threadId, sessionId: 'session-a1' })
    assert(again.status === 409, `a populated thread accepted onboarding: HTTP ${again.status}`)
  })

  await test('a complete answer is accepted without a continuation', async () => {
    const directRequests = []
    const directHome = join(home, 'onboard-direct')
    await mkdir(directHome, { recursive: true })
    process.env.DSH_HOME = directHome
    const directLlm = {
      listProviders: () => [{ id: 'demo', name: 'Demo' }],
      listModels: async () => [{ id: 'demo-1', name: 'Demo One' }],
      stream: async function* (options) {
        directRequests.push(options)
        yield { type: 'text-delta', index: 0, text: onboardingBriefing }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const directHost = await mountHost(services, { cacheBust: '?onboarding=2', llm: directLlm })
    const booted = await directHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
    const directThread = booted.json.workspaceThread.id
    const { frames } = await directHost.post({ op: 'onboarding', threadId: directThread, sessionId: 'session-a1' })
    assert(frames.every(frame => frame.type !== 'retry'), 'a complete briefing was retried')
    assert(directRequests.length === 1, `expected one model request, saw ${directRequests.length}`)
    const done = frames.find(frame => frame.type === 'done')
    assert(done !== undefined, 'the direct onboarding turn failed')
    assert(done.thread.messages.at(-1).text === onboardingBriefing, 'the complete briefing was rewritten')
    process.env.DSH_HOME = onboardHome
  })

  await test('a tool-grounded onboarding answer is not retried', async () => {
    const toolRequests = []
    const toolHome = join(home, 'onboard-tools')
    await mkdir(toolHome, { recursive: true })
    process.env.DSH_HOME = toolHome
    const toolLlm = {
      listProviders: () => [{ id: 'demo', name: 'Demo' }],
      listModels: async () => [{ id: 'demo-1', name: 'Demo One' }],
      stream: async function* (options) {
        toolRequests.push(options)
        if (toolRequests.length === 1) {
          yield {
            type: 'block-end',
            block: { type: 'tool-call', id: 'call-1', name: 'glob', arguments: '{"pattern":"README.md"}' },
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: onboardingBriefing }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const toolHost = await mountHost(services, { cacheBust: '?onboarding=3', llm: toolLlm })
    const booted = await toolHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
    const toolThread = booted.json.workspaceThread.id
    const { frames } = await toolHost.post({ op: 'onboarding', threadId: toolThread, sessionId: 'session-a1' })
    assert(frames.some(frame => frame.type === 'tool'), 'the inspection call never ran')
    assert(frames.every(frame => frame.type !== 'retry'), 'a tool-grounded turn was retried')
    assert(toolRequests.length === 2, `expected the tool round plus the answer, saw ${toolRequests.length}`)
    process.env.DSH_HOME = onboardHome
  })

  await test('a typed prompt that stalls on a preamble auto-continues, runs tools, and completes', async () => {
    const typedRequests = []
    const typedHome = join(home, 'typed-store')
    await mkdir(typedHome, { recursive: true })
    process.env.DSH_HOME = typedHome
    const typedPreamble = "I'll locate the project files and check the structure."
    const typedAnswer = 'The project contains one README.md file. It is a small test workspace.'
    const typedLlm = {
      listProviders: () => [{ id: 'demo', name: 'Demo' }],
      listModels: async () => [{ id: 'demo-1', name: 'Demo One' }],
      stream: async function* (options) {
        for (const message of options.messages ?? []) {
          if (message.role !== 'assistant') continue
          // In-turn assistant messages reach the same adapters as history.
          assert(message.source !== undefined, 'a tool-round assistant message lost its source')
          void message.source.replayState
        }
        typedRequests.push({
          system: options.system,
          tools: (options.tools ?? []).map(spec => spec.name),
          hasToolResult: (options.messages ?? []).some(message => message.role === 'tool'),
          lastUser: [...(options.messages ?? [])]
            .reverse()
            .find(message => message.role === 'user')
            ?.content?.find(block => block.type === 'text')?.text ?? '',
        })
        if (typedRequests.length === 1) {
          yield { type: 'text-delta', index: 0, text: typedPreamble }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (typedRequests.length === 2) {
          yield {
            type: 'block-end',
            block: { type: 'tool-call', id: 'call-typed', name: 'read', arguments: '{"file_path":"README.md"}' },
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: typedAnswer }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const typedHost = await mountHost(services, { cacheBust: '?typed=1', llm: typedLlm })
    const booted = await typedHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
    const typedThread = booted.json.workspaceThread.id
    const prompt = 'Inspect this project and tell me what is in it.'
    const { frames } = await typedHost.post({ op: 'send', threadId: typedThread, text: prompt, sessionId: 'session-a1' })

    const retry = frames.find(frame => frame.type === 'retry')
    assert(retry !== undefined, 'the stalled typed turn was not continued')
    assert(retry.reason === 'preamble', `unexpected retry reason: ${retry.reason}`)
    assert(typedRequests.length === 3, `expected preamble, tool round and answer, saw ${typedRequests.length} requests`)
    assert(typedRequests.every(request => request.tools.includes('read')), 'a typed model round lost the read tool')
    assert(typedRequests.every(request => request.tools.includes('grep')), 'a typed model round lost the grep tool')
    assert(typedRequests[0].system.includes('ONBOARDING TURN') === false, 'a typed turn was prompted as onboarding')
    assert(/HANDOFF PROMPT FORMAT/.test(typedRequests[0].system), 'the system prompt carries no handoff formatting rule')
    assert(/fenced code block/i.test(typedRequests[0].system), 'the system prompt does not require a fenced handoff block')
    assert(typedRequests[0].system.includes('```text') && typedRequests[0].system.includes('```markdown'),
      'the system prompt does not name the accepted fence languages')
    assert(/do not split it into several fences/i.test(typedRequests[0].system),
      'the system prompt permits splitting a handoff prompt across fences')
    assert(/WRITING STYLE/.test(typedRequests[0].system), 'the system prompt carries no writing style rule')
    assert(/Avoid em-dashes/i.test(typedRequests[0].system), 'the system prompt allows em-dashes')
    assert(/at most one level of clean section labels/i.test(typedRequests[0].system),
      'the system prompt does not limit section-label depth')
    assert(/short paragraphs/i.test(typedRequests[0].system), 'the system prompt does not ask for short paragraphs')
    assert(typedRequests[2].hasToolResult === true, 'tool results were not fed back to the model')
    assert(
      typedRequests[1].lastUser.includes('Proceed immediately—call the read/search tools now to inspect those sections and complete the full response.'),
      `the silent nudge was not injected: ${typedRequests[1].lastUser.slice(0, 120)}`,
    )

    const tool = frames.find(frame => frame.type === 'tool')
    assert(tool !== undefined, 'the continuation never invoked a tool')
    assert(String(tool.label).includes('README.md'), `the wrong tool ran: ${tool.label}`)
    const done = frames.find(frame => frame.type === 'done')
    assert(done !== undefined, `the typed turn failed: ${JSON.stringify(frames.at(-1))}`)
    const assistant = done.thread.messages.at(-1)
    assert(assistant.text === typedAnswer, `the typed answer was not completed: ${assistant.text}`)
    assert(assistant.text.includes(typedPreamble) === false, 'the stalled preamble survived into the final answer')
    assert(done.thread.messages.some(message => message.role === 'user' && message.text === prompt), 'the typed prompt was not stored')
    process.env.DSH_HOME = onboardHome
  })

  await test('assistant history carries the source that replay adapters dereference', async () => {
    const replayRequests = []
    const replayHome = join(home, 'replay-store')
    await mkdir(replayHome, { recursive: true })
    process.env.DSH_HOME = replayHome
    const replayLlm = {
      listProviders: () => [{ id: 'demo', name: 'Demo' }],
      listModels: async () => [{ id: 'demo-1', name: 'Demo One' }],
      stream: async function* (options) {
        replayRequests.push(options)
        for (const message of options.messages ?? []) {
          if (message.role !== 'assistant') continue
          // Mirror dsh-llm and dsh-llm-pi-ai, which read this property
          // unconditionally. Before the source fix this threw the live TypeError.
          if (message.source === undefined) {
            throw new TypeError("Cannot read properties of undefined (reading 'replayState')")
          }
          void message.source.replayState
          assert(message.source.kind === 'model', 'an assistant history source lost its model kind')
          assert(typeof message.source.provider === 'string', 'an assistant history source lost its provider')
          assert(typeof message.source.model === 'string', 'an assistant history source lost its model')
        }
        yield { type: 'text-delta', index: 0, text: 'Yes, that looks right.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const replayHost = await mountHost(services, { cacheBust: '?replay=1', llm: replayLlm })
    const booted = await replayHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
    const replayThread = booted.json.workspaceThread.id

    const first = await replayHost.post({ op: 'send', threadId: replayThread, text: 'Is the workspace readable?', sessionId: 'session-a1' })
    assert(first.frames.some(frame => frame.type === 'done'), `the first turn failed: ${JSON.stringify(first.frames.at(-1))}`)
    assert(first.frames.every(frame => frame.type !== 'retry'), 'the short real answer was retried')

    // Simulate a refresh/thread reload before the next turn.
    await replayHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
    await replayHost.post({ op: 'getThread', threadId: replayThread })

    const second = await replayHost.post({ op: 'send', threadId: replayThread, text: 'Does that still hold?', sessionId: 'session-a1' })
    assert(second.frames.some(frame => frame.type === 'done'), `the history turn failed: ${JSON.stringify(second.frames.at(-1))}`)
    assert(second.frames.every(frame => frame.type !== 'retry'), 'the short real answer was retried after reload')

    const retried = await replayHost.post({ op: 'regenerate', threadId: replayThread, sessionId: 'session-a1' })
    assert(retried.frames.some(frame => frame.type === 'done'), `regenerate failed: ${JSON.stringify(retried.frames.at(-1))}`)
    assert(replayRequests.length === 3, `expected three model calls, saw ${replayRequests.length}`)
    const historyRequest = replayRequests[1]
    const assisted = historyRequest.messages.filter(message => message.role === 'assistant')
    assert(assisted.length === 1, `expected one assistant history message, saw ${assisted.length}`)
    assert(assisted[0].source.provider === 'demo' && assisted[0].source.model === 'demo-1',
      `the assistant source lost its attribution: ${JSON.stringify(assisted[0].source)}`)
    process.env.DSH_HOME = onboardHome
  })

  await test('a gerund announcement such as Starting onboarding now is continued', async () => {
    const gerundRequests = []
    const gerundHome = join(home, 'gerund-store')
    await mkdir(gerundHome, { recursive: true })
    process.env.DSH_HOME = gerundHome
    const gerundPreamble = 'Starting onboarding now — locating the required and optional documents.'
    const gerundAnswer = 'The workspace contains one README.md describing the demo project.'
    const gerundLlm = {
      listProviders: () => [{ id: 'demo', name: 'Demo' }],
      listModels: async () => [{ id: 'demo-1', name: 'Demo One' }],
      stream: async function* (options) {
        gerundRequests.push(options)
        if (gerundRequests.length === 1) {
          yield { type: 'text-delta', index: 0, text: gerundPreamble }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (gerundRequests.length === 2) {
          yield {
            type: 'block-end',
            block: { type: 'tool-call', id: 'call-gerund', name: 'glob', arguments: '{"pattern":"README.md"}' },
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: gerundAnswer }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const gerundHost = await mountHost(services, { cacheBust: '?gerund=1', llm: gerundLlm })
    const booted = await gerundHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
    const gerundThread = booted.json.workspaceThread.id
    const { frames } = await gerundHost.post({ op: 'send', threadId: gerundThread, text: 'Brief me on this project.', sessionId: 'session-a1' })

    const retry = frames.find(frame => frame.type === 'retry')
    assert(retry !== undefined, 'the gerund announcement was not continued')
    assert(retry.reason === 'preamble', `unexpected retry reason: ${retry.reason}`)
    assert(gerundRequests.length === 3, `expected preamble, tool round and answer, saw ${gerundRequests.length} requests`)
    assert(frames.some(frame => frame.type === 'tool'), 'the continuation never invoked a tool')
    const done = frames.find(frame => frame.type === 'done')
    assert(done !== undefined, `the gerund turn failed: ${JSON.stringify(frames.at(-1))}`)
    const assistant = done.thread.messages.at(-1)
    assert(assistant.text === gerundAnswer, `the answer was not completed: ${assistant.text}`)
    assert(assistant.text.includes(gerundPreamble) === false, 'the stalled gerund preamble survived into the final answer')
    process.env.DSH_HOME = onboardHome
  })

  await test('a mid-turn intent after a glob is continued into a read and a complete answer', async () => {
    const midRequests = []
    const midHome = join(home, 'mid-turn-store')
    await mkdir(midHome, { recursive: true })
    process.env.DSH_HOME = midHome
    const firstNarration = 'AGENTS.md and PROJECT_STATE.md are the key documents.'
    const midNarration = 'PROJECT_STATE.md is very large (~140k characters). Let me page through its key sections.'
    const midAnswer = 'The project is a demo workspace. AGENTS.md defines the rules; PROJECT_STATE.md records its state.'
    const midLlm = {
      listProviders: () => [{ id: 'demo', name: 'Demo' }],
      listModels: async () => [{ id: 'demo-1', name: 'Demo One' }],
      stream: async function* (options) {
        midRequests.push({
          lastUser: [...(options.messages ?? [])]
            .reverse()
            .find(message => message.role === 'user')
            ?.content?.find(block => block.type === 'text')?.text ?? '',
        })
        if (midRequests.length === 1) {
          yield { type: 'text-delta', index: 0, text: firstNarration }
          yield {
            type: 'block-end',
            block: { type: 'tool-call', id: 'call-glob', name: 'glob', arguments: '{"pattern":"*.md"}' },
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (midRequests.length === 2) {
          yield { type: 'text-delta', index: 0, text: midNarration }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (midRequests.length === 3) {
          yield {
            type: 'block-end',
            block: { type: 'tool-call', id: 'call-read', name: 'read', arguments: '{"file_path":"PROJECT_STATE.md"}' },
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: midAnswer }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const midHost = await mountHost(services, { cacheBust: '?midturn=1', llm: midLlm })
    const booted = await midHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
    const midThread = booted.json.workspaceThread.id
    const { frames } = await midHost.post({
      op: 'send',
      threadId: midThread,
      text: 'Give me the full onboarding report for this workspace.',
      sessionId: 'session-a1',
    })

    const retry = frames.find(frame => frame.type === 'retry')
    assert(retry !== undefined, 'the mid-turn intent after the glob was not continued')
    assert(retry.reason === 'preamble', `unexpected retry reason: ${retry.reason}`)
    assert(midRequests.length === 4, `expected glob, narration, read and answer, saw ${midRequests.length} requests`)
    assert(midRequests[2].lastUser.includes('inspect those sections'), 'the read round did not receive the continuation nudge')
    const toolFrames = frames.filter(frame => frame.type === 'tool')
    assert(toolFrames.some(frame => frame.name === 'glob'), 'the glob round never executed')
    assert(toolFrames.some(frame => frame.name === 'read'), 'the continuation never read PROJECT_STATE.md')

    const streamed = frames.filter(frame => frame.type === 'delta').map(frame => frame.text ?? '').join('')
    assert(streamed.includes('key documents.\n\nPROJECT_STATE.md is very large'), 'cross-round text was glued after the glob')
    assert(streamed.includes('key sections.\n\nThe project is a demo workspace'), 'cross-round text was glued after the narration')
    assert(streamed.includes('key sections.The project') === false, 'the stalled narration glued onto the final answer')

    const done = frames.find(frame => frame.type === 'done')
    assert(done !== undefined, `the mid-turn report failed: ${JSON.stringify(frames.at(-1))}`)
    const assistant = done.thread.messages.at(-1)
    assert(assistant.text === midAnswer, `the final answer was not completed: ${assistant.text}`)
    assert(assistant.text.includes(midNarration) === false, 'the stalled narration survived into the final answer')
    assert(assistant.text.includes(firstNarration) === false, 'the glob-round narration survived into the final answer')
    process.env.DSH_HOME = onboardHome
  })

  await test('a turn can use more than four tool rounds before answering', async () => {
    const longRequests = []
    const longHome = join(home, 'long-loop-store')
    await mkdir(longHome, { recursive: true })
    process.env.DSH_HOME = longHome
    const longAnswer = 'The multi-round report is complete.'
    const longLlm = {
      listProviders: () => [{ id: 'demo', name: 'Demo' }],
      listModels: async () => [{ id: 'demo-1', name: 'Demo One' }],
      stream: async function* (options) {
        longRequests.push(options)
        if (longRequests.length <= 6) {
          yield {
            type: 'block-end',
            block: { type: 'tool-call', id: `call-${longRequests.length}`, name: 'glob', arguments: '{"pattern":"README.md"}' },
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: longAnswer }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const longHost = await mountHost(services, { cacheBust: '?longloop=1', llm: longLlm })
    const booted = await longHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
    const longThread = booted.json.workspaceThread.id
    const { frames } = await longHost.post({ op: 'send', threadId: longThread, text: 'Read every document.', sessionId: 'session-a1' })
    assert(longRequests.length === 7, `expected six tool rounds and one answer, saw ${longRequests.length} requests`)
    assert(frames.filter(frame => frame.type === 'tool').length === 6, 'not every tool round executed')
    const done = frames.find(frame => frame.type === 'done')
    assert(done !== undefined, `the long tool loop failed: ${JSON.stringify(frames.at(-1))}`)
    assert(done.thread.messages.at(-1).text === longAnswer, 'the long tool loop did not finish with its answer')
    process.env.DSH_HOME = onboardHome
  })

  await test('a length-truncated answer auto-continues and stitches seamlessly', async () => {
    const lengthRequests = []
    const lengthHome = join(home, 'length-store')
    await mkdir(lengthHome, { recursive: true })
    process.env.DSH_HOME = lengthHome
    const firstPart = 'The report begins. The worker session is named "Four UI fixes in'
    const secondPart = ' progress — the state is active. Additional detail: the task list includes'
    const thirdPart = ' four items.'
    const expected = 'The report begins. The worker session is named "Four UI fixes in progress — the state is active. Additional detail: the task list includes four items.'
    const nudge = 'Continue seamlessly from the exact word where you stopped—do not repeat earlier sections.'
    const lengthLlm = {
      listProviders: () => [{ id: 'demo', name: 'Demo' }],
      listModels: async () => [{ id: 'demo-1', name: 'Demo One' }],
      stream: async function* (options) {
        lengthRequests.push({
          maxTokens: options.maxTokens,
          lastUser: [...(options.messages ?? [])]
            .reverse()
            .find(message => message.role === 'user')
            ?.content?.find(block => block.type === 'text')?.text ?? '',
        })
        if (lengthRequests.length === 1) {
          yield { type: 'text-delta', index: 0, text: firstPart }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
          return
        }
        if (lengthRequests.length === 2) {
          yield { type: 'text-delta', index: 0, text: secondPart }
          yield { type: 'finish', reason: { kind: 'length' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: thirdPart }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const lengthHost = await mountHost(services, { cacheBust: '?length=1', llm: lengthLlm })
    const booted = await lengthHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
    const lengthThread = booted.json.workspaceThread.id
    const { frames } = await lengthHost.post({
      op: 'send',
      threadId: lengthThread,
      text: 'Report the full project state.',
      sessionId: 'session-a1',
    })

    assert(lengthRequests.length === 3, `expected two continuations and an answer, saw ${lengthRequests.length} requests`)
    assert(lengthRequests.every(request => request.maxTokens >= 8192), 'the output token budget stayed restrictive')
    assert(lengthRequests[1].lastUser.includes(nudge), 'the first length continuation received no seamless nudge')
    assert(lengthRequests[2].lastUser.includes(nudge), 'the second length continuation received no seamless nudge')
    const streamed = frames.filter(frame => frame.type === 'delta').map(frame => frame.text ?? '').join('')
    assert(streamed === expected, `live text was not stitched seamlessly: ${JSON.stringify(streamed)}`)
    const done = frames.find(frame => frame.type === 'done')
    assert(done !== undefined, `the length-continued turn failed: ${JSON.stringify(frames.at(-1))}`)
    assert(done.message.text === expected, `the stored answer was not stitched: ${done.message.text}`)
    assert(done.message.interrupted === undefined, 'a completed length continuation was marked interrupted')
    assert(frames.every(frame => frame.type !== 'retry'), 'a length continuation emitted a visible retry frame')
    process.env.DSH_HOME = onboardHome
  })

  await test('a long assistant answer is stored without character truncation', async () => {
    const longHome = join(home, 'long-answer-store')
    await mkdir(longHome, { recursive: true })
    process.env.DSH_HOME = longHome
    const longText = 'A complete report line.\n'.repeat(1500)
    const longLlm = {
      listProviders: () => [{ id: 'demo', name: 'Demo' }],
      listModels: async () => [{ id: 'demo-1', name: 'Demo One' }],
      stream: async function* () {
        yield { type: 'text-delta', index: 0, text: longText }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const longHost = await mountHost(services, { cacheBust: '?longanswer=1', llm: longLlm })
    const booted = await longHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
    const longThread = booted.json.workspaceThread.id
    const { frames } = await longHost.post({ op: 'send', threadId: longThread, text: 'Give me everything.', sessionId: 'session-a1' })
    const done = frames.find(frame => frame.type === 'done')
    assert(done !== undefined, `the long answer turn failed: ${JSON.stringify(frames.at(-1))}`)
    assert(done.message.text.length === longText.length, `the answer was truncated to ${done.message.text.length} chars`)
    assert(done.message.text === longText, 'the stored answer differs from the model output')
    process.env.DSH_HOME = onboardHome
  })
} finally {
  process.env.DSH_HOME = previousOnboardHome
}

const effortRequests = []
const effortLlm = {
  listProviders: () => [{ id: 'demo', name: 'Demo' }],
  listModels: async () => [{ id: 'demo-1', name: 'Demo One' }, { id: 'demo-2', name: 'Demo Two' }],
  resolveModelInfo: async (provider, model) => model === 'demo-2'
    ? { provider, id: model, name: 'Demo Two' }
    : {
      provider,
      id: model,
      name: 'Demo One',
      reasoning: {
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Max' },
        ],
        defaultEffort: 'high',
      },
    },
  stream: async function* (options) {
    effortRequests.push(options)
    yield { type: 'text-delta', index: 0, text: 'Effort noted.' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}
const effortServices = {
  ...services,
  agentDefaultModel: { currentSelection: () => ({ provider: 'demo', model: 'demo-1', reasoningEffort: 'off' }) },
}
const effortHome = join(home, 'effort-store')
const previousEffortHome = process.env.DSH_HOME
process.env.DSH_HOME = effortHome
let effortHost
try {
  effortHost = await mountHost(effortServices, { cacheBust: '?effort=1', llm: effortLlm })
} finally {
  process.env.DSH_HOME = previousEffortHome
}

await test('the model catalog reports effort support and maps the Host default', async () => {
  liveSession('session-a1', 40)
  const { json } = await effortHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
  assert(json.ok === true, `bootstrap failed: ${json.error}`)
  assert(json.workspaceThread.effort === 'low', `off should map to low, saw ${json.workspaceThread.effort}`)
  const demo = json.models.find(group => group.id === 'demo')
  const one = demo?.models?.find(model => model.id === 'demo-1')
  const two = demo?.models?.find(model => model.id === 'demo-2')
  assert(one?.reasoning?.efforts?.map(entry => entry.id).join(',') === 'low,high,max',
    `unexpected efforts: ${JSON.stringify(one?.reasoning)}`)
  assert(two?.reasoning === undefined, 'an unsupported model advertised efforts')
})

await test('thread effort persists and changes the next request without resetting history', async () => {
  const boot = await effortHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
  const threadId = boot.json.workspaceThread.id
  effortRequests.length = 0
  const first = await effortHost.post({ op: 'send', threadId, text: 'first turn', sessionId: 'session-a1' })
  const firstDone = first.frames.find(frame => frame.type === 'done')
  assert(firstDone !== undefined, 'the first effort turn failed')
  assert(effortRequests.at(-1)?.reasoningEffort === 'low',
    `the default effort did not reach the request: ${effortRequests.at(-1)?.reasoningEffort}`)
  const messageCount = firstDone.thread.messages.length

  const set = await effortHost.post({ op: 'setEffort', threadId, effort: 'max' })
  assert(set.json.ok === true, `setEffort failed: ${set.json.error}`)
  assert(set.json.thread.effort === 'max', `stored effort is ${set.json.thread.effort}`)
  assert(set.json.thread.messages.length === messageCount, 'changing effort altered the transcript')

  effortRequests.length = 0
  const second = await effortHost.post({ op: 'send', threadId, text: 'second turn', sessionId: 'session-a1' })
  const secondDone = second.frames.find(frame => frame.type === 'done')
  assert(secondDone !== undefined, 'the second effort turn failed')
  assert(effortRequests.at(-1)?.reasoningEffort === 'max', 'the selected effort did not reach the next request')
  assert(effortRequests.at(-1).messages.length > 1, 'changing effort reset the session history')
  assert(secondDone.thread.messages.some(message => message.role === 'user' && message.text === 'first turn'),
    'the earlier turn was lost')

  const invalid = await effortHost.post({ op: 'setEffort', threadId, effort: 'medium' })
  assert(invalid.status === 400, `an unsupported effort was accepted: HTTP ${invalid.status}`)

  const omit = await effortHost.post({ op: 'setEffort', threadId, effort: '' })
  assert(omit.json.ok === true && omit.json.thread.effort === '', 'the omit sentinel did not persist')
  effortRequests.length = 0
  await effortHost.post({ op: 'send', threadId, text: 'third turn', sessionId: 'session-a1' })
  assert('reasoningEffort' in effortRequests.at(-1) === false, 'the omit sentinel still sent the field')

  await effortHost.post({ op: 'setEffort', threadId, effort: 'max' })
  const switched = await effortHost.post({ op: 'setModel', threadId, provider: 'demo', model: 'demo-2' })
  assert(switched.json.thread.effort === '', 'a model without effort kept the old selection')
})

await test('a version 1 store migrates effort without losing threads', async () => {
  const migrationHome = join(home, 'effort-migration')
  const orchestratorDir = join(migrationHome, 'orchestrator')
  await mkdir(orchestratorDir, { recursive: true })
  const legacy = {
    id: 'th-legacy',
    mode: 'workspace',
    title: 'Legacy',
    workspacePath: realpathSync(projectA),
    workspaceName: 'alpha',
    provider: 'demo',
    model: 'demo-1',
    routingSessionId: 'session-legacy',
    summary: '',
    messages: [
      { id: 'u1', role: 'user', text: 'old question', at: 1 },
      { id: 'a1', role: 'assistant', text: 'old answer', at: 2 },
    ],
    createdAt: 1,
    updatedAt: 2,
  }
  await writeFile(join(orchestratorDir, 'threads.v1.json'), JSON.stringify({
    version: 1,
    threads: { 'th-legacy': legacy },
    settings: {},
    workspaceOpenState: {},
  }))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = migrationHome
  let migrationHost
  try {
    migrationHost = await mountHost(effortServices, { cacheBust: '?effort-migration=1', llm: effortLlm })
  } finally {
    process.env.DSH_HOME = previous
  }
  liveSession('session-a1', 40)
  const boot = await migrationHost.post({ op: 'bootstrap', sessionId: 'session-a1' })
  const thread = boot.json.workspaceThread
  assert(thread.id === 'th-legacy', `migration opened ${thread.id}`)
  assert(thread.messages.length === 2 && thread.messages[0].text === 'old question', 'migration lost messages')
  assert(thread.effort === '', `a legacy thread should use omit, saw ${thread.effort}`)
  const set = await migrationHost.post({ op: 'setEffort', threadId: 'th-legacy', effort: 'high' })
  assert(set.json.ok === true, `setEffort after migration failed: ${set.json.error}`)
  const stored = JSON.parse(await readFile(join(orchestratorDir, 'threads.v1.json'), 'utf8'))
  assert(stored.version === 2, `the migrated store is version ${stored.version}`)
  assert(stored.threads['th-legacy'].effort === 'high', 'the migrated effort was not written')
  assert(stored.threads['th-legacy'].messages.length === 2
    && stored.threads['th-legacy'].messages[0].text === 'old question', 'the round trip lost messages')
})

await test('the exact opencode-go GLM-5.3-Flash route resolves its reasoning efforts', async () => {
  const resolved = []
  const opencodeLlm = {
    listProviders: () => [{ id: 'opencode-go', name: 'opencode-go' }],
    listModels: async (provider) => provider === 'opencode-go'
      ? [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' }]
      : [],
    resolveModelInfo: async (provider, model) => {
      resolved.push({ provider, model })
      return {
        provider,
        id: model,
        name: 'GLM-5.3-Flash',
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
            { id: 'max', name: 'Max' },
          ],
          defaultEffort: 'high',
        },
      }
    },
    stream: async function* () {
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const opencodeServices = {
    ...services,
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'opencode-go', model: 'glm-5.3-flash', reasoningEffort: 'high' }),
    },
  }
  const opencodeHome = join(home, 'opencode-catalog')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = opencodeHome
  let opencodeHost
  try {
    opencodeHost = await mountHost(opencodeServices, { cacheBust: '?opencode-catalog=1', llm: opencodeLlm })
  } finally {
    process.env.DSH_HOME = previous
  }
  assert(resolved.length === 0, 'the catalog resolved a model before bootstrap')
  const { json } = await opencodeHost.post({ op: 'bootstrap' })
  assert(json.ok === true, `bootstrap failed: ${json.error}`)
  assert(resolved.some(call => call.provider === 'opencode-go' && call.model === 'glm-5.3-flash'),
    `the exact route was not resolved: ${JSON.stringify(resolved)}`)
  const group = json.models.find(entry => entry.id === 'opencode-go')
  const model = group?.models?.find(entry => entry.id === 'glm-5.3-flash')
  assert(model?.reasoning?.efforts?.map(entry => entry.id).join(',') === 'low,high,max',
    `the opencode-go efforts did not reach the catalog: ${JSON.stringify(model)}`)
  assert(model?.reasoning?.defaultEffort === 'high', 'the opencode-go default effort was lost')
})

await rm(home, { recursive: true, force: true })

/* ------------------------------------------------------------ client tests -- */

/**
 * Mount the Client half and render the panel against a fake Host.
 *
 * The harness carries a tiny hook runtime, so the real component tree renders:
 * that is what makes attach/remove/send behaviour observable without a browser.
 * @returns the fake controller, render helpers, and recorded requests.
 */
async function mountClient(options = {}) {
  let loaded
  globalThis.window = { __ModuleLoader__: { load(entry) { loaded = entry } } }
  const storage = new Map()
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => { storage.set(key, String(value)) },
  }

  let hooks = []
  let cursor = 0
  let dirty = false
  let queuedEffects = []
  const useState = (initial) => {
    const index = cursor++
    if (hooks[index] === undefined) {
      hooks[index] = { value: typeof initial === 'function' ? initial() : initial, deps: undefined, cleanups: [] }
    }
    const slot = hooks[index]
    return [slot.value, (next) => {
      const value = typeof next === 'function' ? next(slot.value) : next
      if (Object.is(value, slot.value)) return
      slot.value = value
      dirty = true
    }]
  }
  const useEffect = (effect, deps) => {
    const index = cursor++
    const previous = hooks[index]
    const same = previous !== undefined && deps !== undefined && previous.deps !== undefined
      && deps.length === previous.deps.length
      && deps.every((value, position) => Object.is(value, previous.deps[position]))
    if (same) return
    if (previous !== undefined) for (const cleanup of previous.cleanups) cleanup()
    hooks[index] = { value: undefined, deps, cleanups: [] }
    queuedEffects.push(() => {
      const cleanup = effect()
      if (typeof cleanup === 'function') hooks[index].cleanups.push(cleanup)
    })
  }
  const useMemo = (factory, deps) => {
    const index = cursor++
    const previous = hooks[index]
    const same = previous !== undefined && deps !== undefined && previous.deps !== undefined
      && deps.length === previous.deps.length
      && deps.every((value, position) => Object.is(value, previous.deps[position]))
    if (same) return previous.value
    const value = factory()
    hooks[index] = { value, deps }
    return value
  }
  const useRef = (initial) => {
    const index = cursor++
    if (hooks[index] === undefined) hooks[index] = { value: { current: initial } }
    return hooks[index].value
  }
  // One persistent fake textarea node so autosize measurements survive renders,
  // just like the real DOM node React keeps.
  const composerNode = {
    type: 'textarea',
    props: {},
    children: [],
    style: {},
    dataset: {},
    scrollHeight: 0,
    offsetHeight: 48,
    clientHeight: 46,
    value: '',
    focus() {
      if (globalThis.document !== undefined) globalThis.document.activeElement = composerNode
    },
  }
  // One persistent transcript viewport, so the pin-to-bottom effect has a real
  // scrollTop/scrollHeight pair to drive across renders.
  const threadListeners = new Set()
  const threadNode = {
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    addEventListener(type, handler) { if (type === 'scroll') threadListeners.add(handler) },
    removeEventListener(type, handler) { threadListeners.delete(handler) },
    fireScroll() { for (const handler of [...threadListeners]) handler() },
  }
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      if (typeof type === 'function') {
        const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
        return type({ ...(props ?? {}), children: flat })
      }
      const element = { type, props: props ?? {}, children }
      if (type === 'textarea' && element.props.className === 'orch-input') {
        composerNode.props = element.props
        composerNode.children = children
        composerNode.value = typeof element.props.value === 'string' ? element.props.value : ''
        if (element.props.ref !== undefined && typeof element.props.ref === 'object') {
          element.props.ref.current = composerNode
        }
        return composerNode
      }
      if (type === 'div' && element.props.className === 'orch-thread'
        && element.props.ref !== undefined && typeof element.props.ref === 'object') {
        element.props.ref.current = threadNode
      }
      return element
    },
    useState,
    useEffect,
    useLayoutEffect: useEffect,
    useMemo,
    useCallback: (fn, deps) => useMemo(() => fn, deps),
    useRef,
  }

  const pane = { opened: [], closed: [], handlers: [] }
  const calls = []
  const sidebar = {
    mountedSession: 'session-1',
    listeners: new Set(),
    tabs: [],
    mounted: {
      getSnapshot() { return sidebar.mountedSession },
      subscribe(fn) { sidebar.listeners.add(fn); return () => sidebar.listeners.delete(fn) },
    },
    openTabs: { getSnapshot: () => sidebar.tabs.slice() },
    openTab(kind, options) { pane.opened.push({ kind, options }) },
    close(tabId) { pane.closed.push(tabId) },
    registerCloseHandler(kind, handler) { pane.handlers.push({ kind, handler }); return () => {} },
  }

  const sentMessages = []
  const promptSends = []
  const modelFixture = Array.isArray(options.models)
    ? options.models
    : [{ id: 'demo', name: 'Demo', models: [{ id: 'demo-1', name: 'Demo One' }] }]
  const state = {
    holdFactory: null,
    beforeFactory: null,
    failNextSend: false,
    toolLabel: '',
    thread: {
      id: 'th-1',
      mode: 'workspace',
      title: 'Demo project',
      workspacePath: '/Users/demo/project',
      workspaceName: 'Demo project',
      provider: 'demo',
      model: 'demo-1',
      effort: options.effort ?? '',
      summary: '',
      messages: Array.isArray(options.messages)
        ? options.messages
        : options.empty === true
          ? []
          : [{ id: 'm1', role: 'assistant', text: 'Ready.', at: 1, provider: 'demo', model: 'demo-1' }],
    },
  }
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    if (body.op === 'bootstrap') {
      return json({
        ok: true,
        workspace: { key: '/Users/demo/project', path: '/Users/demo/project', name: 'Demo project' },
        workspaceThread: { ...state.thread, messages: undefined },
        ideaThreads: [],
        models: modelFixture,
        defaults: { provider: 'demo', model: 'demo-1' },
        limits: { maxTokens: 800, historyLimit: 20 },
        paths: { projectsRoot: '/Users/demo/Documents' },
        sessionContext: { percent: 59, pressureTokens: 59_000, contextWindow: 100_000 },
        worker: { id: 'session-1', title: 'Fix image attachments' },
        contextThreshold: 70,
        workspaceOpen: true,
      })
    }
    if (body.op === 'getThread') return json({ ok: true, thread: state.thread })
    if (body.op === 'workspaceState') return json({ ok: true, workspaceId: '/Users/demo/project', open: true })
    if (body.op === 'workspaceOpen') return json({ ok: true, workspaceId: '/Users/demo/project', open: body.open === true })
    if (body.op === 'setModel') {
      state.thread = { ...state.thread, provider: body.provider, model: body.model }
      return json({ ok: true, thread: state.thread })
    }
    if (body.op === 'setEffort') {
      state.thread = { ...state.thread, effort: body.effort }
      return json({ ok: true, thread: state.thread })
    }
    if (body.op === 'send' && state.failNextSend) {
      state.failNextSend = false
      return json({ ok: false, error: 'the send failed' }, 500)
    }
    if (body.op === 'send' || body.op === 'onboarding') {
      if (body.op === 'send') sentMessages.push(body)
      const userMessage = {
        id: 'm-user',
        role: 'user',
        text: body.text ?? 'Onboarding: brief me on this project.',
        at: 2,
        ...(body.op === 'onboarding' ? { source: 'onboarding' } : {}),
        ...(Array.isArray(body.attachments) && body.attachments.length > 0
          ? {
            attachments: body.attachments.map((attachment, index) => ({
              id: `att-${index}`,
              name: attachment.name,
              mimeType: attachment.mimeType,
              size: attachment.size ?? 10,
              path: `/Users/demo/.dsh/orchestrator/attachments/att-${index}-${attachment.name}`,
              isImage: /^image\//.test(attachment.mimeType),
              ...(/^image\//.test(attachment.mimeType)
                ? {
                  dataUrl: attachment.dataUrl
                    ?? `data:${attachment.mimeType};base64,${attachment.data ?? ''}`,
                }
                : {}),
            })),
          }
          : {}),
      }
      const nextThread = {
        ...state.thread,
        messages: [...state.thread.messages, userMessage, { id: 'm-2', role: 'assistant', text: 'Done.', at: 3 }],
      }
      state.thread = nextThread
      const toolLabel = state.toolLabel
      state.toolLabel = ''
      const frames = [
        { type: 'accepted', userMessage, thread: nextThread },
        ...(toolLabel === '' ? [] : [{ type: 'tool', name: 'demo', label: toolLabel }]),
        { type: 'delta', text: 'Done.' },
        { type: 'done', message: { id: 'm-2', role: 'assistant', text: 'Done.', at: 3 }, thread: nextThread },
      ]
      const beforeFactory = state.beforeFactory
      state.beforeFactory = null
      if (typeof beforeFactory === 'function') {
        // A turn whose every frame waits on the test, so the interval between
        // submit and the accepted frame is observable.
        const gate = beforeFactory()
        let controllerRef
        const streamBody = new ReadableStream({
          start(controller) {
            controllerRef = controller
            const encoder = new TextEncoder()
            gate.then(() => {
              try {
                for (const frame of frames) controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`))
                controller.close()
              } catch {
                /* the test stopped the turn before the gate opened */
              }
            })
          },
          cancel() { /* aborted by the panel */ },
        })
        if (init.signal !== undefined && init.signal !== null) {
          init.signal.addEventListener('abort', () => {
            try {
              controllerRef?.error(new DOMException('Aborted', 'AbortError'))
            } catch {
              /* already errored or closed */
            }
          }, { once: true })
        }
        return new Response(streamBody, { status: 200 })
      }
      const holdFactory = state.holdFactory
      state.holdFactory = null
      if (typeof holdFactory === 'function') {
        // A turn whose final frames wait on the test, so the running spinner is
        // observable between the accepted frame and the done frame.
        const gate = holdFactory()
        let controllerRef
        const streamBody = new ReadableStream({
          start(controller) {
            controllerRef = controller
            const encoder = new TextEncoder()
            controller.enqueue(encoder.encode(`${JSON.stringify(frames[0])}\n`))
            let cursor = 1
            while (cursor < frames.length && frames[cursor].type === 'tool') {
              controller.enqueue(encoder.encode(`${JSON.stringify(frames[cursor])}\n`))
              cursor += 1
            }
            gate.then(() => {
              try {
                for (const frame of frames.slice(cursor)) controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`))
                controller.close()
              } catch {
                /* the test stopped the turn before the gate opened */
              }
            })
          },
          cancel() { /* aborted by the panel */ },
        })
        if (init.signal !== undefined && init.signal !== null) {
          init.signal.addEventListener('abort', () => {
            try {
              controllerRef?.error(new DOMException('Aborted', 'AbortError'))
            } catch {
              /* already errored or closed */
            }
          }, { once: true })
        }
        return new Response(streamBody, { status: 200 })
      }
      return new Response(frames.map(frame => `${JSON.stringify(frame)}\n`).join(''), { status: 200 })
    }
    if (body.op === 'thread.clear') {
      state.thread = { ...state.thread, messages: [], summary: '' }
      return json({ ok: true, cleared: 2, thread: state.thread, ideaThreads: [] })
    }
    if (body.op === 'dispatch') {
      return json({ ok: true, routedTo: 'existing', sessionId: body.sessionId, contextPercent: 59, threshold: 70, reason: 'ok' })
    }
    if (body.op === 'dispatch_prompt') {
      promptSends.push(body)
      const fresh = body.target === 'new'
      return json({
        ok: true,
        sessionId: fresh ? 'session-new' : 'session-1',
        sessionTitle: fresh ? 'New worker session' : 'Fix image attachments',
        target: body.target,
        created: fresh,
        workspaceId: body.workspaceId,
      })
    }
    return json({ ok: false, error: `unexpected op ${body.op}` }, 400)
  }
  function json(value, status = 200) {
    return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
  }

  const ctx = {
    get(name) { return name === 'sidebarRight' ? sidebar : undefined },
    effect(fn) { fn() },
    locale: {
      bind: () => (key, params) => (params === undefined ? key : `${key}(${Object.entries(params).map(([k, v]) => `${k}=${String(v)}`).join(',')})`),
      register: () => () => {},
    },
    sidebarRightTabs: { register: () => () => {} },
    slots: {
      inject: (key, callback) => { callback(); return () => {} },
      register(options, component) {
        if (options.name === 'sidebar.right.pane.tab') panel.component = component
        return () => {}
      },
    },
  }
  const panel = { component: undefined }
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  new Function('window', 'require', source)(globalThis.window, specifier => {
    if (specifier !== 'react') throw new Error(`unexpected require: ${specifier}`)
    return React
  })
  const plugin = loaded.factory(specifier => {
    if (specifier !== 'react') throw new Error(`unexpected require: ${specifier}`)
    return React
  })
  plugin.apply(ctx)
  assert(panel.component !== undefined, 'the tab body never registered')

  const injected = { sessionId: 'session-1', ...{} }
  // The slot inject callback builds the real props; replay it with the fake session.
  injected.sessionId = 'session-1'
  let tree
  // Stable props keep useCallback/useEffect identities stable across the fake
  // renderer's re-renders, matching the real slot host.
  const translate = (key, params) => (params === undefined
    ? key
    : `${key}(${Object.entries(params).map(([k, v]) => `${k}=${String(v)}`).join(',')})`)
  const openWorkspace = async () => {}
  const getActiveSessionId = () => sidebar.mountedSession
  const markPaneOpen = () => {}
  const render = () => {
    cursor = 0
    queuedEffects = []
    const queued = queuedEffects
    tree = panel.component({ sessionId: 'session-1', translate, openWorkspace, getActiveSessionId, markPaneOpen })
    dirty = false
    for (const effect of queued) effect()
  }
  const settle = async (rounds = 40) => {
    for (let round = 0; round < rounds; round += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
      if (dirty) render()
      else if (round > 2) return
    }
  }
  const switchTo = async (sessionId) => {
    sidebar.mountedSession = sessionId
    for (const listener of [...sidebar.listeners]) listener()
    await new Promise(resolve => setTimeout(resolve, 20))
  }

  render()
  await settle()
  return {
    pane,
    calls,
    sidebar,
    sentMessages,
    promptSends,
    switchTo,
    settle,
    render,
    tree: () => tree,
    /** Make the next streamed answer hold its tail until the returned resolver runs. */
    holdNextStream(factory) { state.holdFactory = factory },
    /** Make the next streamed answer hold before any frame, including accepted. */
    holdBeforeAccepted(factory) { state.beforeFactory = factory },
    /** Give the next streamed turn one tool frame before its tail. */
    nextTool(label) { state.toolLabel = label },
    /** Make the next send fail before acceptance. */
    failNextSend() { state.failNextSend = true },
  }
}

/** Walk a rendered tree, calling `visit` on every element node. */
function walkTree(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { for (const child of node) walkTree(child, visit); return }
  if (typeof node !== 'object') return
  visit(node)
  for (const child of node.children ?? []) walkTree(child, visit)
}

/** Collect rendered element nodes matching a predicate. */
function findAllIn(tree, predicate) {
  const found = []
  walkTree(tree, node => { if (node.type !== undefined && predicate(node)) found.push(node) })
  return found
}

/** Concatenate the text content of a rendered node. */
function textIn(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textIn).join('')
  return (node.children ?? []).map(textIn).join('')
}

/** Chips currently rendered in the composer attachment row. */
function dockChips(tree) {
  const strip = findAllIn(tree, node => node.props?.className === 'orch-attach')[0]
  return strip === undefined ? [] : findAllIn(strip, node => node.props?.className === 'orch-attach-chip')
}

/** Run a case with a minimal document so focus and Escape behavior is observable. */
async function withFakeDocument(run) {
  const previous = globalThis.document
  const stub = {
    activeElement: null,
    body: { style: {} },
    addEventListener() {},
    removeEventListener() {},
  }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: stub })
  try {
    return await run(stub)
  } finally {
    if (previous === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', { configurable: true, value: previous })
  }
}

/** A fake browser File with the pieces the composer reads. */
function fakeFile(name, mimeType, bytes) {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  return {
    name,
    type: mimeType,
    size: bytes.byteLength,
    async arrayBuffer() { return buffer },
  }
}

/** A fake File whose byte read stays pending until the test releases it. */
function gatedFile(name, mimeType, bytes, gate) {
  const file = fakeFile(name, mimeType, bytes)
  const read = file.arrayBuffer
  file.arrayBuffer = async () => {
    await gate
    return read()
  }
  return file
}

/** Deterministic non-zero bytes of a chosen length. */
function largeBytes(size, seed) {
  const bytes = new Uint8Array(size)
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + seed) & 0xff
  return bytes
}

const client = await mountClient()

await test('the client subscribes to the mounted session', () => {
  assert(client.sidebar.listeners.size === 1, `expected one mounted subscriber, saw ${client.sidebar.listeners.size}`)
  assert(client.pane.handlers.length === 1, 'the explicit-close handler was not registered')
  assert(client.pane.handlers[0].kind === 'orchestrator', 'the close handler is registered for the wrong kind')
})

await test('a session switch in an open workspace restores the pane', async () => {
  const before = client.pane.opened.length
  client.sidebar.tabs = []
  await client.switchTo('session-a1')
  assert(client.pane.opened.length === before + 1, 'the watcher did not open the pane')
  assert(client.pane.opened.at(-1).kind === 'orchestrator', 'the wrong tab kind was opened')
})

await test('switching inside the same workspace keeps the pane without reopening it', async () => {
  client.sidebar.tabs = [{ sessionId: 'session-a2', tabId: 'tab-a2', kind: 'orchestrator', contentId: 'x' }]
  const before = client.pane.opened.length
  await client.switchTo('session-a2')
  assert(client.pane.opened.length === before, 'a workspace that is already open was reopened')
  assert(client.pane.closed.length === 0, 'a workspace that is open was closed')
})

await test('switching to an unseen workspace hides a restored pane', async () => {
  globalThis.fetch = ((original) => async (url, init) => {
    const body = JSON.parse(init.body)
    if (body.op === 'workspaceState') return new Response(JSON.stringify({ ok: true, workspaceId: '/other', open: false }), { status: 200 })
    return original(url, init)
  })(globalThis.fetch)
  client.sidebar.tabs = [{ sessionId: 'session-b1', tabId: 'tab-b1', kind: 'orchestrator', contentId: 'x' }]
  await client.switchTo('session-b1')
  assert(client.pane.closed.includes('tab-b1'), 'the unseen workspace did not close its restored tab')
})

await test('an explicit close records the workspace as closed', async () => {
  client.calls.length = 0
  client.pane.handlers[0].handler('session-a1')
  await new Promise(resolve => setTimeout(resolve, 20))
  const write = client.calls.find(call => call.op === 'workspaceOpen' && call.sessionId === 'session-a1')
  assert(write !== undefined, 'the close handler did not reach the host')
  assert(write.open === false, 'the close handler recorded an open state')
})

/* ------------------------------------------------------ attachments -- */

await test('the composer offers a native attach control', async () => {
  await client.switchTo('session-1')
  client.render()
  await client.settle()
  const buttons = findAllIn(client.tree(), node => node.props?.className === 'orch-icon-btn orch-attach-open')
  assert(buttons.length === 1, `expected one attach button, saw ${buttons.length}`)
  assert(buttons[0].props['data-tip'] === 'action.attach', `unexpected tip: ${buttons[0].props['data-tip']}`)
  assert(buttons[0].props.title === undefined, 'the attach button still carries a native title')
  assert(buttons[0].props['aria-label'] === 'action.attach', 'the attach button has no accessible name')
  const inputs = findAllIn(client.tree(), node => node.type === 'input' && node.props?.type === 'file')
  assert(inputs.length === 1, `expected one file input, saw ${inputs.length}`)
  assert(inputs[0].props.multiple === true, 'the file input does not accept multiple files')
  assert(inputs[0].props.accept === undefined, 'the file input restricts file types')
})

await test('picking an image and a document queues both, and remove drops one', async () => {
  const input = findAllIn(client.tree(), node => node.type === 'input' && node.props?.type === 'file')[0]
  const image = fakeFile('shot.png', 'image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
  const doc = fakeFile('notes.txt', 'text/plain', new TextEncoder().encode('hello notes'))
  input.props.onChange({ target: { files: [image, doc], value: '' } })
  await new Promise(resolve => setTimeout(resolve, 20))
  client.render()
  await client.settle()

  const chips = dockChips(client.tree())
  console.log('  queued chip tips:', chips.map(chip => chip.props['data-tip']).join(' | '))
  assert(chips.length === 2, `expected two queued attachments, saw ${chips.length}`)
  assert(chips.every(chip => !String(textIn(chip)).includes('shot.png')
    && !String(textIn(chip)).includes('notes.txt')), 'a dock chip renders a visible file name')
  assert(chips.every(chip => String(chip.props['data-tip']).includes(' · ')),
    'a dock chip has no drawn tooltip text')
  assert(chips.some(chip => String(chip.props['data-tip']).includes('shot.png'))
    && chips.some(chip => String(chip.props['data-tip']).includes('notes.txt')),
  'a dock chip lost its file name in the tooltip')
  assert(chips.every(chip => String(chip.props['aria-label']).includes(' · ')),
    'a dock chip lost its accessible name')
  assert(chips.every(chip => chip.props.title === undefined), 'a dock chip still carries a native title')
  assert(findAllIn(client.tree(), node => node.props?.className === 'orch-attach-thumb').length === 1,
    'the image did not render a thumbnail')
  const badges = findAllIn(client.tree(), node => node.props?.className === 'orch-attach-badge')
  assert(badges.length === 1 && textIn(badges[0]) === 'TXT', 'the document did not render its extension badge')

  const removers = findAllIn(client.tree(), node => node.props?.className === 'orch-attach-remove')
  assert(removers.length === 2, `expected a remove control per chip, saw ${removers.length}`)
  assert(removers.every(button => button.props['data-tip'] === 'attach.remove'),
    'a remove control has no drawn tooltip')
  removers[removers.length - 1].props.onClick()
  await client.settle()
  const remaining = dockChips(client.tree())
  assert(remaining.length === 1, `remove left ${remaining.length} chips`)
  assert(String(remaining[0].props['data-tip']).includes('shot.png'), 'the wrong chip was removed')
  assert(String(remaining[0].props['aria-label']).includes('shot.png'), 'the surviving chip lost its accessible name')
})

await test('sending carries the queued files and clears the strip', async () => {
  client.sentMessages.length = 0
  const input = findAllIn(client.tree(), node => node.type === 'input' && node.props?.type === 'file')[0]
  input.props.onChange({
    target: { files: [fakeFile('notes.txt', 'text/plain', new TextEncoder().encode('hello notes'))], value: '' },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  client.render()
  await client.settle()

  const textarea = findAllIn(client.tree(), node => node.props?.className === 'orch-input')[0]
  textarea.props.onChange({ target: { value: 'please review' } })
  await client.settle()
  const send = findAllIn(client.tree(), node => node.props?.className === 'orch-send')[0]
  send.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 30))
  client.render()
  await client.settle()

  const request = client.sentMessages.at(-1)
  assert(request !== undefined, 'the message never reached the host')
  assert(Array.isArray(request.attachments) && request.attachments.length === 2,
    `expected two attachments on the wire, saw ${request.attachments?.length}`)
  const names = request.attachments.map(item => item.name)
  assert(names.includes('shot.png') && names.includes('notes.txt'), `unexpected attachments: ${names.join(',')}`)
  const imagePayload = request.attachments.find(item => item.mimeType === 'image/png')
  assert(typeof imagePayload?.dataUrl === 'string' && imagePayload.dataUrl.startsWith('data:image/png;base64,'),
    'the image left the composer without its data URL')
  assert(dockChips(client.tree()).length === 0,
    'the queued strip was not cleared after sending')

  const userRows = findAllIn(client.tree(), node => node.props?.className === 'orch-msg' && node.props?.['data-role'] === 'user')
  const bubble = findAllIn(userRows.at(-1), node => node.props?.className === 'orch-bubble')[0]
  assert(bubble !== undefined, 'the sent user bubble is missing')
  const attachIndex = bubble.children.findIndex(child => child?.props?.className === 'orch-bubble-attach')
  const bodyIndex = bubble.children.findIndex(child => child?.props?.className === 'orch-bubble-body')
  assert(attachIndex >= 0 && bodyIndex >= 0 && attachIndex < bodyIndex,
    'the attachment block is not above the message text inside the bubble')
  const thumbnail = findAllIn(bubble, node => node.type === 'img' && node.props?.className === 'orch-attach-thumb')[0]
  assert(thumbnail !== undefined, 'the sent bubble rendered no image thumbnail')
  assert(String(thumbnail.props.src).startsWith('data:image/png;base64,'), 'the bubble thumbnail lost its preview')
})

await test('an image can be sent without text and renders above the bubble text', async () => {
  client.sentMessages.length = 0
  const input = findAllIn(client.tree(), node => node.type === 'input' && node.props?.type === 'file')[0]
  input.props.onChange({
    target: { files: [fakeFile('image-only.png', 'image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]))], value: '' },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  client.render()
  await client.settle()

  const send = findAllIn(client.tree(), node => node.props?.className === 'orch-send').at(-1)
  assert(send !== undefined, 'the send control is missing')
  assert(send.props.disabled === false, 'an image with no text cannot be sent')
  send.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 30))
  client.render()
  await client.settle()

  const request = client.sentMessages.at(-1)
  assert(request !== undefined, 'the image-only message never reached the host')
  assert(request.text === 'See the attached files.', `unexpected fallback text: ${request.text}`)
  assert(request.attachments.length === 1, 'the image-only message carried no attachment')
  assert(String(request.attachments[0].dataUrl).startsWith('data:image/png;base64,'),
    'the image-only payload lost its data URL')

  const userRows = findAllIn(client.tree(), node => node.props?.className === 'orch-msg' && node.props?.['data-role'] === 'user')
  const bubble = findAllIn(userRows.at(-1), node => node.props?.className === 'orch-bubble')[0]
  const attachIndex = bubble.children.findIndex(child => child?.props?.className === 'orch-bubble-attach')
  const bodyIndex = bubble.children.findIndex(child => child?.props?.className === 'orch-bubble-body')
  assert(attachIndex >= 0 && attachIndex < bodyIndex, 'the image-only thumbnail is not above the text')
  assert(findAllIn(bubble, node => node.type === 'img').length === 1, 'the image-only bubble has no thumbnail')
})

await test('a failed send keeps the composer attachments and restores the draft', async () => {
  client.failNextSend()
  const input = findAllIn(client.tree(), node => node.type === 'input' && node.props?.type === 'file')[0]
  input.props.onChange({
    target: { files: [fakeFile('retry.png', 'image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]))], value: '' },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  client.render()
  await client.settle()

  const textarea = findAllIn(client.tree(), node => node.props?.className === 'orch-input')[0]
  textarea.props.onChange({ target: { value: 'retry this image' } })
  await client.settle()
  const send = findAllIn(client.tree(), node => node.props?.className === 'orch-send').at(-1)
  send.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 40))
  client.render()
  await client.settle()

  assert(dockChips(client.tree()).length === 1,
    'the failed send lost the queued attachment')
  const restored = findAllIn(client.tree(), node => node.props?.className === 'orch-input')[0]
  assert(restored.props.value === 'retry this image', `the failed send did not restore the draft: ${restored.props.value}`)
  const error = findAllIn(client.tree(), node => node.props?.className === 'orch-error')[0]
  assert(error !== undefined, 'the failed send produced no error banner')

  const remove = findAllIn(client.tree(), node => node.props?.className === 'orch-attach-remove')[0]
  if (remove !== undefined) {
    remove.props.onClick()
    await client.settle()
  }
})

await test('the overflow menu can clear the thread without touching the pane state', async () => {
  client.calls.length = 0
  client.render()
  await client.settle()

  const overflow = findAllIn(client.tree(), node => node.props?.className === 'orch-icon-btn' && node.props?.['aria-label'] === 'action.more')[0]
  assert(overflow !== undefined, 'the overflow trigger is missing')
  overflow.props.onClick()
  await client.settle()
  const rows = findAllIn(client.tree(), node => node.props?.className === 'orch-menu-row')
  const clearRow = rows.find(row => String(textIn(row)).includes('action.clear'))
  assert(clearRow !== undefined, 'Clear thread is not in the overflow menu')
  console.log('  overflow rows:', rows.map(row => String(textIn(row)).split('(')[0]).join(' | '))
  clearRow.props.onClick()
  await client.settle()

  const confirms = findAllIn(client.tree(), node => node.props?.className === 'orch-confirm')
  assert(confirms.length === 1, 'the clear confirmation did not open')
  assert(String(textIn(confirms[0])).includes('confirm.clear'), 'the confirmation does not explain what will happen')
  const danger = findAllIn(client.tree(), node => node.props?.className === 'orch-btn' && node.props?.['data-tone'] === 'danger')[0]
  assert(danger !== undefined, 'the confirmation has no clear action')
  danger.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 25))
  client.render()
  await client.settle()

  const request = client.calls.find(call => call.op === 'thread.clear')
  assert(request !== undefined, 'the clear never reached the host')
  assert(request.threadId === 'th-1', `unexpected thread cleared: ${request.threadId}`)
  assert(findAllIn(client.tree(), node => node.props?.className === 'orch-msg').length === 0,
    'messages are still rendered after the clear')
  const note = findAllIn(client.tree(), node => node.props?.className === 'orch-note')[0]
  assert(note !== undefined && String(textIn(note)).includes('note.cleared'), 'the clear produced no feedback')
  assert(client.calls.some(call => call.op === 'workspaceOpen') === false, 'clearing touched the pane state')
})

await test('the footer context indicator carries a session tooltip', async () => {
  client.render()
  await client.settle()
  const meta = findAllIn(client.tree(), node => node.props?.className === 'orch-foot-meta')[0]
  assert(meta !== undefined, 'the context indicator is missing from the footer')
  console.log('  context tooltip:', JSON.stringify(meta.props.title))
  assert(String(meta.props.title).startsWith('Session · '), `unexpected tooltip: ${meta.props.title}`)
})

await test('the transcript activity line renders a circular spinner until the turn lands', async () => {
  client.render()
  await client.settle()
  let release
  client.holdNextStream(() => new Promise(resolve => { release = resolve }))

  const textarea = findAllIn(client.tree(), node => node.props?.className === 'orch-input')[0]
  assert(textarea !== undefined, 'the composer input is missing')
  textarea.props.onChange({ target: { value: 'inspect the project' } })
  await client.settle()
  const send = findAllIn(client.tree(), node => node.props?.className === 'orch-send').at(-1)
  assert(send !== undefined && send.props.disabled === false, 'the send control is not ready')
  send.props.onClick()

  await new Promise(resolve => setTimeout(resolve, 25))
  client.render()
  await client.settle(5)

  const running = findAllIn(client.tree(), node => node.props?.className === 'orch-activity')[0]
  assert(running !== undefined, 'the transcript shows no activity line while streaming')
  assert(running.props['aria-busy'] === 'true', 'the activity line is not exposed as busy')
  assert(findAllIn(client.tree(), node => String(node.props?.className ?? '').includes('orch-spinner')).length === 1,
    'the activity line is not the only spinner rendered while streaming')
  const composerShell = findAllIn(client.tree(), node => node.props?.className === 'orch-composer')[0]
  assert(composerShell !== undefined, 'the composer is missing while streaming')
  assert(findAllIn(composerShell, node => String(node.props?.className ?? '').includes('orch-spinner')).length === 0,
    'the composer still renders an activity indicator')
  assert(findAllIn(client.tree(), node => node.props?.className === 'orch-run').length === 0,
    'the composer still renders a running pill')
  assert(String(textIn(running)).includes('status.working'), `unexpected running label: ${textIn(running)}`)

  release()
  await new Promise(resolve => setTimeout(resolve, 50))
  client.render()
  await client.settle()
  assert(findAllIn(client.tree(), node => node.props?.className === 'orch-activity').length === 0,
    'the activity line outlived the completed turn')
  assert(findAllIn(client.tree(), node => node.props?.className === 'orch-run').length === 0,
    'the composer rendered a running pill')
  assert(findAllIn(client.tree(), node => String(node.props?.className ?? '').includes('orch-spinner')).length === 0,
    'the spinner outlived the completed turn')
})

await test('the transcript activity line shows the active tool label', async () => {
  client.render()
  await client.settle()
  let release
  client.holdNextStream(() => new Promise(resolve => { release = resolve }))
  client.nextTool('Reading index.js')

  const textarea = findAllIn(client.tree(), node => node.props?.className === 'orch-input')[0]
  textarea.props.onChange({ target: { value: 'read the entry point' } })
  await client.settle()
  const send = findAllIn(client.tree(), node => node.props?.className === 'orch-send').at(-1)
  send.props.onClick()

  await new Promise(resolve => setTimeout(resolve, 25))
  client.render()
  await client.settle(5)

  const running = findAllIn(client.tree(), node => node.props?.className === 'orch-activity')[0]
  assert(running !== undefined, 'the transcript shows no activity line for a tool call')
  assert(String(textIn(running)).includes('Reading index.js'),
    `the activity line lost the tool label: ${textIn(running)}`)
  assert(String(textIn(running)).includes('status.working') === false,
    'the activity line fell back to the working label while a tool label was set')

  release()
  await new Promise(resolve => setTimeout(resolve, 50))
  client.render()
  await client.settle()
  assert(findAllIn(client.tree(), node => node.props?.className === 'orch-activity').length === 0,
    'the activity line outlived the completed turn')
})

await test('stopping a turn clears the spinner without waiting for the stream', async () => {
  let release
  client.holdNextStream(() => new Promise(resolve => { release = resolve }))
  client.render()
  await client.settle()

  const textarea = findAllIn(client.tree(), node => node.props?.className === 'orch-input')[0]
  textarea.props.onChange({ target: { value: 'stop this turn' } })
  await client.settle()
  const send = findAllIn(client.tree(), node => node.props?.className === 'orch-send').at(-1)
  send.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 25))
  client.render()
  await client.settle(5)

  assert(findAllIn(client.tree(), node => String(node.props?.className ?? '').includes('orch-spinner')).length >= 1,
    'the spinner was not running before the stop')
  const stop = findAllIn(client.tree(), node => node.props?.className === 'orch-stop')[0]
  assert(stop !== undefined, 'the stop control is missing while streaming')
  stop.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 40))
  client.render()
  await client.settle()

  assert(findAllIn(client.tree(), node => node.props?.className === 'orch-activity').length === 0,
    'the activity line survived the stop')
  assert(findAllIn(client.tree(), node => node.props?.className === 'orch-run').length === 0,
    'the composer rendered a running pill after the stop')
  assert(findAllIn(client.tree(), node => String(node.props?.className ?? '').includes('orch-spinner')).length === 0,
    'the spinner survived the stop')
  release()
  await new Promise(resolve => setTimeout(resolve, 50))
})

await test('the transcript scrolls to the bottom as soon as a turn starts', async () => {
  const scrollClient = await mountClient()
  await scrollClient.settle()
  const threadElement = findAllIn(scrollClient.tree(), node => node.props?.className === 'orch-thread')[0]
  assert(threadElement !== undefined, 'the transcript container is missing')
  const thread = threadElement.props.ref.current
  assert(thread !== undefined, 'the transcript ref was not attached')
  thread.scrollHeight = 720
  thread.scrollTop = 0

  let release
  scrollClient.holdBeforeAccepted(() => new Promise(resolve => { release = resolve }))
  const textarea = findAllIn(scrollClient.tree(), node => node.props?.className === 'orch-input')[0]
  textarea.props.onChange({ target: { value: 'pin the transcript on start' } })
  await scrollClient.settle()
  const send = findAllIn(scrollClient.tree(), node => node.props?.className === 'orch-send').at(-1)
  send.props.onClick()

  await new Promise(resolve => setTimeout(resolve, 15))
  scrollClient.render()
  await scrollClient.settle(2)

  assert(thread.scrollTop === 720, `the transcript did not pin on turn start: ${thread.scrollTop}`)
  assert(findAllIn(scrollClient.tree(), node => node.props?.['data-streaming'] === 'true').length === 0,
    'a delta frame arrived before the scroll assertion')
  assert(findAllIn(scrollClient.tree(), node => node.props?.className === 'orch-activity').length === 1,
    'the turn did not start before the scroll assertion')
  release()
  await new Promise(resolve => setTimeout(resolve, 40))
  scrollClient.render()
  await scrollClient.settle()
})

await test('the jump to latest control follows the transcript scroll position', async () => {
  const jumpClient = await mountClient()
  await jumpClient.settle()
  const transcript = findAllIn(jumpClient.tree(), node => node.props?.className === 'orch-thread')[0]
  assert(transcript !== undefined, 'the transcript container is missing')
  const node = transcript.props.ref.current
  assert(node !== undefined, 'the transcript ref was not attached')
  node.clientHeight = 300
  node.scrollHeight = 900
  node.scrollTop = 600
  node.fireScroll()
  await jumpClient.settle()
  assert(findAllIn(jumpClient.tree(), node => node.props?.['aria-label'] === 'action.jumpToLatest').length === 0,
    'the jump control is visible while the transcript is at the bottom')

  node.scrollTop = 500
  node.fireScroll()
  await jumpClient.settle()
  const jump = findAllIn(jumpClient.tree(), node => node.props?.['aria-label'] === 'action.jumpToLatest')[0]
  assert(jump !== undefined, 'the jump control is missing when the transcript is scrolled away')
  assert(jump.props['data-tip'] === 'action.jumpToLatest', 'the jump control has the wrong tip')
  assert(jump.props.title === undefined, 'the jump control still carries a native title')
  jump.props.onClick()
  await jumpClient.settle()
  assert(node.scrollTop === 900, `the jump control did not reach the bottom: ${node.scrollTop}`)
  assert(findAllIn(jumpClient.tree(), node => node.props?.['aria-label'] === 'action.jumpToLatest').length === 0,
    'the jump control outlived the jump')
})

await test('the model popover offers per-thread reasoning effort and hides it for unsupported models', async () => {
  const effortClient = await mountClient({
    effort: 'high',
    models: [{
      id: 'demo',
      name: 'Demo',
      models: [
        {
          id: 'demo-1',
          name: 'Demo One',
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'high',
          },
        },
        { id: 'demo-2', name: 'Demo Two' },
      ],
    }],
  })
  await effortClient.settle()
  const messageCount = findAllIn(effortClient.tree(), node => node.props?.className === 'orch-msg').length
  const triggerParts = () => {
    const trigger = findAllIn(effortClient.tree(), node => node.props?.className === 'orch-model-trigger')[0]
    assert(trigger !== undefined, 'the model trigger is missing')
    const name = findAllIn(trigger, node => node.props?.className === 'orch-model-name-part')[0]
    const effort = findAllIn(trigger, node => node.props?.className === 'orch-model-effort')[0]
    return { trigger, name, effort }
  }
  const initialTrigger = triggerParts()
  assert(initialTrigger.name !== undefined && String(textIn(initialTrigger.name)) === 'Demo One',
    'the trigger model name span is missing or wrong')
  assert(initialTrigger.effort !== undefined && String(textIn(initialTrigger.effort)) === 'effort.high',
    'the trigger effort span is missing or wrong')
  assert(String(textIn(initialTrigger.trigger)) === 'Demo One effort.high',
    `the trigger combined text changed: ${String(textIn(initialTrigger.trigger))}`)
  assert(initialTrigger.trigger.props['aria-label'] === 'header.model: Demo One effort.high',
    `the trigger aria label does not name the selection: ${initialTrigger.trigger.props['aria-label']}`)
  const openMenu = async () => {
    const trigger = findAllIn(effortClient.tree(), node => node.props?.className === 'orch-model-trigger')[0]
    assert(trigger !== undefined, 'the model trigger is missing')
    trigger.props.onClick()
    await effortClient.settle()
  }

  await openMenu()
  const menu = findAllIn(effortClient.tree(), node => node.props?.className === 'orch-model-menu')[0]
  assert(menu !== undefined, 'the model popover is missing')
  const orderedGroups = findAllIn(menu, node => node.props?.className === 'orch-effort'
    || node.props?.className === 'orch-model-group')
  assert(orderedGroups[0]?.props?.className === 'orch-effort',
    'the effort group does not render above the model groups')
  assert(orderedGroups.some(node => node.props?.className === 'orch-model-group'),
    'the popover lost its model groups')
  const group = findAllIn(effortClient.tree(), node => node.props?.className === 'orch-effort')[0]
  assert(group !== undefined, 'the effort section is missing')
  assert(group.props['aria-label'] === 'effort.label', 'the effort group has no label')
  const options = findAllIn(group, node => node.props?.className === 'orch-effort-option')
  assert(options.length === 3, `expected default, low, and high options, saw ${options.length}`)
  const labels = options.map(textIn)
  assert(labels.includes('effort.default') && labels.includes('effort.low') && labels.includes('effort.high'),
    `unexpected effort labels: ${labels.join(',')}`)
  const high = options.find(option => textIn(option) === 'effort.high')
  assert(high?.props?.['data-active'] === 'true', 'the current effort is not marked')
  assert(high?.props?.['aria-pressed'] === true, 'the current effort is not pressed')
  assert(high?.props?.['data-tip'] === 'effort.high', 'the effort option has no drawn tooltip text')
  assert(high?.props?.title === undefined, 'the effort option carries a native title')

  options.find(option => textIn(option) === 'effort.low').props.onClick()
  await effortClient.settle()
  let call = effortClient.calls.filter(entry => entry.op === 'setEffort').at(-1)
  assert(call?.effort === 'low' && call?.threadId === 'th-1', `unexpected setEffort call: ${JSON.stringify(call)}`)
  const low = findAllIn(effortClient.tree(), node => node.props?.className === 'orch-effort-option')
    .find(option => textIn(option) === 'effort.low')
  assert(low?.props?.['data-active'] === 'true', 'the selected effort is not marked')
  assert(findAllIn(effortClient.tree(), node => node.props?.className === 'orch-msg').length === messageCount,
    'changing effort changed the transcript')

  findAllIn(effortClient.tree(), node => node.props?.className === 'orch-effort-option')
    .find(option => textIn(option) === 'effort.default').props.onClick()
  await effortClient.settle()
  call = effortClient.calls.filter(entry => entry.op === 'setEffort').at(-1)
  assert(call?.effort === '', 'the default effort did not select the omit sentinel')
  const omitTrigger = triggerParts()
  assert(omitTrigger.name !== undefined && String(textIn(omitTrigger.name)) === 'Demo One',
    `the trigger model name changed for the omit default: ${String(textIn(omitTrigger.name))}`)
  assert(omitTrigger.effort === undefined, 'the effort span rendered for the omit default')
  assert(omitTrigger.trigger.props['aria-label'] === 'header.model: Demo One',
    `the trigger aria label kept the omit effort: ${omitTrigger.trigger.props['aria-label']}`)

  const unsupported = findAllIn(effortClient.tree(), node => node.props?.className === 'orch-model-row'
    && String(textIn(node)).includes('Demo Two'))[0]
  assert(unsupported !== undefined, 'the unsupported model row is missing')
  unsupported.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  effortClient.render()
  await effortClient.settle()
  await openMenu()
  assert(findAllIn(effortClient.tree(), node => node.props?.className === 'orch-effort').length === 0,
    'the effort section stayed visible for an unsupported model')
  const switchedTrigger = triggerParts()
  assert(switchedTrigger.name !== undefined && String(textIn(switchedTrigger.name)) === 'Demo Two',
    `the trigger model name changed after a model switch: ${String(textIn(switchedTrigger.name))}`)
  assert(switchedTrigger.effort === undefined, 'the effort span survived a switch to an unsupported model')
  assert(findAllIn(effortClient.tree(), node => node.props?.className === 'orch-msg').length === messageCount,
    'switching models reset the transcript')
})

await test('the model trigger keeps a long model name and its effort word apart', async () => {
  const longName = 'DeepSeek V4.1 Flash Long Context Preview'
  const longClient = await mountClient({
    effort: 'high',
    models: [{
      id: 'demo',
      name: 'Demo',
      models: [{
        id: 'demo-1',
        name: longName,
        reasoning: {
          efforts: [{ id: 'high', name: 'High' }],
          defaultEffort: 'high',
        },
      }],
    }],
  })
  await longClient.settle()
  const trigger = findAllIn(longClient.tree(), node => node.props?.className === 'orch-model-trigger')[0]
  assert(trigger !== undefined, 'the model trigger is missing')
  const namePart = findAllIn(trigger, node => node.props?.className === 'orch-model-name-part')[0]
  const effortPart = findAllIn(trigger, node => node.props?.className === 'orch-model-effort')[0]
  assert(namePart !== undefined && String(textIn(namePart)) === longName,
    'the long model name is not in its own span')
  assert(effortPart !== undefined && String(textIn(effortPart)) === 'effort.high',
    'the effort word is not in its own span')
  assert(String(textIn(trigger)) === `${longName} effort.high`,
    `the long trigger text changed: ${String(textIn(trigger))}`)
  assert(trigger.props['aria-label'] === `header.model: ${longName} effort.high`,
    `the long trigger aria label lost the selection: ${trigger.props['aria-label']}`)
})

await test('pasting files focuses the composer', async () => {
  const pasteClient = await mountClient()
  await pasteClient.settle()
  await withFakeDocument(async (doc) => {
    const composer = findAllIn(pasteClient.tree(), node => node.props?.className === 'orch-composer')[0]
    assert(composer !== undefined, 'the composer is missing')
    let prevented = false
    composer.props.onPaste({
      preventDefault: () => { prevented = true },
      clipboardData: { files: [fakeFile('pasted.png', 'image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]))] },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    pasteClient.render()
    await pasteClient.settle()

    assert(prevented === true, 'paste did not prevent the browser default')
    const textarea = findAllIn(pasteClient.tree(), node => node.props?.className === 'orch-input')[0]
    assert(doc.activeElement === textarea, 'paste did not focus the textarea')
  })
})

await test('dropping files focuses the composer and its remove control empties the dock', async () => {
  const dropClient = await mountClient()
  await dropClient.settle()
  await withFakeDocument(async (doc) => {
    const composer = findAllIn(dropClient.tree(), node => node.props?.className === 'orch-composer')[0]
    assert(composer !== undefined, 'the composer is missing')
    let prevented = false
    composer.props.onDrop({
      preventDefault: () => { prevented = true },
      dataTransfer: { files: [fakeFile('dropped.png', 'image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]))] },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    dropClient.render()
    await dropClient.settle()

    assert(prevented === true, 'drop did not prevent the browser default')
    const textarea = findAllIn(dropClient.tree(), node => node.props?.className === 'orch-input')[0]
    assert(doc.activeElement === textarea, 'drop did not focus the textarea')
    assert(dockChips(dropClient.tree()).length === 1, 'the dropped chip is missing from the dock')

    const remove = findAllIn(dropClient.tree(), node => node.props?.className === 'orch-attach-remove')[0]
    assert(remove !== undefined, 'the dropped chip has no remove control')
    remove.props.onClick()
    await dropClient.settle()
    assert(dockChips(dropClient.tree()).length === 0, 'the remove control did not empty the dock')
  })
})

await test('an empty file does not steal focus from the composer', async () => {
  const focusClient = await mountClient()
  await focusClient.settle()
  await withFakeDocument(async (doc) => {
    const sentinel = { id: 'sentinel' }
    doc.activeElement = sentinel
    const composer = findAllIn(focusClient.tree(), node => node.props?.className === 'orch-composer')[0]
    let prevented = false
    composer.props.onPaste({
      preventDefault: () => { prevented = true },
      clipboardData: { files: [fakeFile('empty.png', 'image/png', new Uint8Array(0))] },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    focusClient.render()
    await focusClient.settle()

    assert(prevented === true, 'paste did not prevent the browser default')
    assert(doc.activeElement === sentinel, 'a rejected file stole focus from the active element')
  })
})

await test('two queued images render side by side as thumbnails in the dock', async () => {
  const dockClient = await mountClient()
  await dockClient.settle()
  const input = findAllIn(dockClient.tree(), node => node.type === 'input' && node.props?.type === 'file')[0]
  input.props.onChange({
    target: {
      files: [
        fakeFile('first.png', 'image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
        fakeFile('second.png', 'image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
      ],
      value: '',
    },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  dockClient.render()
  await dockClient.settle()

  const strip = findAllIn(dockClient.tree(), node => node.props?.className === 'orch-attach')[0]
  assert(strip !== undefined, 'the composer attachment row is missing')
  const chips = findAllIn(strip, node => node.props?.className === 'orch-attach-chip')
  assert(chips.length === 2, `expected two dock chips, saw ${chips.length}`)
  assert(chips.every(chip => String(chip.props['data-tip']).includes(' · ')),
    'a dock chip has no drawn tooltip text')
  assert(chips.some(chip => String(chip.props['data-tip']).includes('first.png'))
    && chips.some(chip => String(chip.props['data-tip']).includes('second.png')),
  'a dock chip lost its file name in the tooltip')
  assert(chips.every(chip => String(chip.props['aria-label']).includes('.png')),
    'a dock chip lost its accessible name')
  assert(findAllIn(strip, node => node.props?.className === 'orch-attach-thumb-button').length === 2,
    'the dock did not render two thumbnails in one row')
  assert(findAllIn(strip, node => node.props?.className === 'orch-attach-remove').length === 2,
    'the dock did not render a remove control per chip')

  const style = findAllIn(dockClient.tree(), node => node.type === 'style')[0]
  const css = textIn(style)
  const row = /\.orch-attach \{([^}]*)\}/.exec(css)
  assert(row !== null, 'the composer attachment row has no style rule')
  assert(row[1].includes('display:flex') && row[1].includes('flex-wrap:wrap') && row[1].includes('gap:6px'),
    'the composer attachment row is not a wrapping flex row with a 6px gap')
  const chipRule = /\.orch-attach-chip \{([^}]*)\}/.exec(css)
  assert(chipRule !== null, 'the attachment chip has no style rule')
  assert(chipRule[1].includes('flex:0 0 auto') && chipRule[1].includes('width:48px'),
    'a dock chip is not constrained to its thumbnail width')
})

await test('the composer attachment strip clears at submit and returns when the send fails', async () => {
  const clearClient = await mountClient()
  await clearClient.settle()
  let release
  clearClient.holdBeforeAccepted(() => new Promise(resolve => { release = resolve }))
  let input = findAllIn(clearClient.tree(), node => node.type === 'input' && node.props?.type === 'file')[0]
  input.props.onChange({
    target: { files: [fakeFile('eager.png', 'image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]))], value: '' },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  clearClient.render()
  await clearClient.settle()
  assert(dockChips(clearClient.tree()).length === 1,
    'the queued image never reached the dock')

  const textarea = findAllIn(clearClient.tree(), node => node.props?.className === 'orch-input')[0]
  textarea.props.onChange({ target: { value: 'send the eager image' } })
  await clearClient.settle()
  const send = findAllIn(clearClient.tree(), node => node.props?.className === 'orch-send').at(-1)
  send.props.onClick()

  await new Promise(resolve => setTimeout(resolve, 15))
  clearClient.render()
  await clearClient.settle(2)
  assert(findAllIn(clearClient.tree(), node => node.props?.className === 'orch-activity').length === 1,
    'the turn did not start before the attachment assertion')
  assert(dockChips(clearClient.tree()).length === 0,
    'the sent chips lingered in the dock before the Host accepted the turn')
  assert(findAllIn(clearClient.tree(), node => node.props?.className === 'orch-bubble-attach').length === 0,
    'a user attachment bubble appeared before the Host accepted the turn')

  release()
  await new Promise(resolve => setTimeout(resolve, 40))
  clearClient.render()
  await clearClient.settle()
  assert(dockChips(clearClient.tree()).length === 0,
    'the accepted turn put the chips back in the dock')
  assert(findAllIn(clearClient.tree(), node => node.props?.className === 'orch-bubble-attach').length === 1,
    'the accepted turn did not move the attachment into the user bubble')

  const failClient = await mountClient()
  await failClient.settle()
  failClient.failNextSend()
  input = findAllIn(failClient.tree(), node => node.type === 'input' && node.props?.type === 'file')[0]
  input.props.onChange({
    target: { files: [fakeFile('retry.png', 'image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]))], value: '' },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  failClient.render()
  await failClient.settle()
  const failTextarea = findAllIn(failClient.tree(), node => node.props?.className === 'orch-input')[0]
  failTextarea.props.onChange({ target: { value: 'this send will fail' } })
  await failClient.settle()
  const failSend = findAllIn(failClient.tree(), node => node.props?.className === 'orch-send').at(-1)
  failSend.props.onClick()

  await new Promise(resolve => setTimeout(resolve, 40))
  failClient.render()
  await failClient.settle()
  assert(failClient.sentMessages.length === 0, 'a send that must fail before acceptance reached the Host')
  assert(dockChips(failClient.tree()).length === 1,
    'the failed send did not put the eagerly cleared chip back in the dock')
})

/* --------------------------------------------------- attachment preview -- */

const previewDataUrl = 'data:image/png;base64,iVBORw0KGgo='
const previewBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
const previewClient = await mountClient({
  messages: [
    {
      id: 'm-preview',
      role: 'user',
      text: 'attached files',
      at: 1,
      attachments: [
        {
          id: 'att-image',
          name: 'screen.png',
          mimeType: 'image/png',
          size: 8,
          isImage: true,
          dataUrl: previewDataUrl,
          path: '/Users/demo/.dsh/orchestrator/attachments/screen.png',
        },
        {
          id: 'att-doc',
          name: 'notes.txt',
          mimeType: 'text/plain',
          size: 11,
          isImage: false,
          path: '/Users/demo/.dsh/orchestrator/attachments/notes.txt',
        },
        {
          id: 'att-path',
          name: 'handoff.png',
          mimeType: 'image/png',
          size: 8,
          isImage: true,
          path: '/Users/demo/.dsh/orchestrator/attachments/handoff.png',
        },
      ],
    },
    { id: 'm1', role: 'assistant', text: 'Ready.', at: 2, provider: 'demo', model: 'demo-1' },
  ],
})
await previewClient.settle()

await test('an image chip opens the lightbox while non-image and path-only chips stay inert', async () => {
  const chips = findAllIn(previewClient.tree(), node => String(node.props?.className ?? '').includes('orch-attach-chip'))
  assert(chips.length === 3, `expected three attachment chips, saw ${chips.length}`)
  assert(chips.every(chip => !['screen.png', 'notes.txt', 'handoff.png']
    .some(name => String(textIn(chip)).includes(name))), 'a compact chip renders visible file text')
  assert(chips.every(chip => String(chip.props['data-tip']).includes(' · ')),
    'a compact chip lost its drawn tooltip text')
  assert(chips.every(chip => chip.props.title === undefined),
    'a compact chip still carries a native title')
  assert(String(chips[0].props['aria-label']).startsWith('screen.png'),
    'a compact chip lost its accessible name')
  const previewButtons = findAllIn(previewClient.tree(), node => node.props?.className === 'orch-attach-thumb-button')
  assert(previewButtons.length === 1, `expected one previewable thumbnail, saw ${previewButtons.length}`)
  assert(previewButtons[0].props['aria-label'] === 'attach.preview', 'the thumbnail has no preview label')
  assert(previewButtons[0].props.title === 'attach.preview', 'the thumbnail has no preview title')
  assert(findAllIn(chips[1], node => node.props?.className === 'orch-attach-thumb-button').length === 0,
    'a non-image chip is clickable')
  assert(findAllIn(chips[2], node => node.props?.className === 'orch-attach-thumb-button').length === 0,
    'a path-only image chip is clickable')

  previewButtons[0].props.onClick()
  await previewClient.settle()

  const overlay = findAllIn(previewClient.tree(), node => node.props?.className === 'orch-lightbox')
  assert(overlay.length === 1, `expected one lightbox, saw ${overlay.length}`)
  const image = findAllIn(overlay[0], node => node.props?.className === 'orch-lightbox-image')[0]
  assert(image !== undefined, 'the lightbox rendered no image')
  assert(image.props.src === previewDataUrl, 'the lightbox opened the wrong image')
  assert(String(textIn(overlay[0])).includes('screen.png'), 'the lightbox does not name the file')
})

await test('the lightbox closes on the close button, the scrim, and Escape', async () => {
  let close = findAllIn(previewClient.tree(), node => String(node.props?.className ?? '').includes('orch-lightbox-close'))[0]
  assert(close !== undefined, 'the lightbox has no close button')
  assert(close.props['aria-label'] === 'attach.closePreview', 'the close button has no accessible name')
  close.props.onClick()
  await previewClient.settle()
  assert(findAllIn(previewClient.tree(), node => node.props?.className === 'orch-lightbox').length === 0,
    'the close button left the lightbox open')

  const reopen = () => findAllIn(previewClient.tree(),
    node => node.props?.className === 'orch-attach-thumb-button')[0]
  reopen().props.onClick()
  await previewClient.settle()
  let overlay = findAllIn(previewClient.tree(), node => node.props?.className === 'orch-lightbox')[0]
  assert(overlay !== undefined, 'the lightbox did not reopen')
  overlay.props.onClick({ target: overlay, currentTarget: overlay })
  await previewClient.settle()
  assert(findAllIn(previewClient.tree(), node => node.props?.className === 'orch-lightbox').length === 0,
    'clicking the scrim left the lightbox open')

  const previousDocument = globalThis.document
  const keyHandlers = new Map()
  const bodyStyle = {}
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      body: { style: bodyStyle },
      addEventListener(type, handler) { keyHandlers.set(type, handler) },
      removeEventListener(type, handler) { if (keyHandlers.get(type) === handler) keyHandlers.delete(type) },
    },
  })
  try {
    reopen().props.onClick()
    await previewClient.settle()
    overlay = findAllIn(previewClient.tree(), node => node.props?.className === 'orch-lightbox')[0]
    assert(overlay !== undefined, 'the lightbox did not open for the Escape check')
    assert(bodyStyle.overflow === 'hidden', 'the panel behind the lightbox can still scroll')
    const onKeyDown = keyHandlers.get('keydown')
    assert(typeof onKeyDown === 'function', 'the lightbox registered no Escape handler')
    onKeyDown({ key: 'Escape' })
    await previewClient.settle()
    assert(findAllIn(previewClient.tree(), node => node.props?.className === 'orch-lightbox').length === 0,
      'Escape left the lightbox open')
    assert(bodyStyle.overflow === '', 'the panel stayed scroll-locked after Escape')
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', { configurable: true, value: previousDocument })
  }
})

await test('a composer image chip previews, and its remove control does not', async () => {
  const pickImage = async () => {
    const input = findAllIn(previewClient.tree(), node => node.type === 'input' && node.props?.type === 'file')[0]
    input.props.onChange({ target: { files: [fakeFile('composer.png', 'image/png', previewBytes)], value: '' } })
    await new Promise(resolve => setTimeout(resolve, 20))
    previewClient.render()
    await previewClient.settle()
    return findAllIn(previewClient.tree(), node => node.props?.className === 'orch-attach')[0]
  }

  let strip = await pickImage()
  assert(strip !== undefined, 'the composer attachment strip is missing')
  const remove = findAllIn(strip, node => node.props?.className === 'orch-attach-remove')[0]
  assert(remove !== undefined, 'the composer chip has no remove control')
  remove.props.onClick()
  await previewClient.settle()
  assert(findAllIn(previewClient.tree(), node => node.props?.className === 'orch-lightbox').length === 0,
    'the remove control opened the preview')

  strip = await pickImage()
  const thumb = findAllIn(strip, node => node.props?.className === 'orch-attach-thumb-button')[0]
  assert(thumb !== undefined, 'the composer image chip is not previewable')
  thumb.props.onClick()
  await previewClient.settle()
  const overlay = findAllIn(previewClient.tree(), node => node.props?.className === 'orch-lightbox')[0]
  assert(overlay !== undefined, 'the composer image chip did not open the lightbox')
  const image = findAllIn(overlay, node => node.props?.className === 'orch-lightbox-image')[0]
  assert(String(image?.props?.src).startsWith('data:image/png;base64,'),
    'the composer preview did not use the queued data URL')
  findAllIn(overlay, node => String(node.props?.className ?? '').includes('orch-lightbox-close'))[0].props.onClick()
  await previewClient.settle()
})

await test('two bubble attachments render side by side as thumbnails', async () => {
  const rowClient = await mountClient({
    messages: [{
      id: 'm-row',
      role: 'user',
      text: 'two images',
      at: 1,
      attachments: [
        {
          id: 'row-1',
          name: 'one.png',
          mimeType: 'image/png',
          size: 8,
          isImage: true,
          dataUrl: previewDataUrl,
          path: '/Users/demo/.dsh/orchestrator/attachments/one.png',
        },
        {
          id: 'row-2',
          name: 'two.png',
          mimeType: 'image/png',
          size: 8,
          isImage: true,
          dataUrl: previewDataUrl,
          path: '/Users/demo/.dsh/orchestrator/attachments/two.png',
        },
      ],
    }],
  })
  await rowClient.settle()

  const strips = findAllIn(rowClient.tree(), node => node.props?.className === 'orch-bubble-attach')
  assert(strips.length === 1, `expected one attachment row, saw ${strips.length}`)
  const thumbs = findAllIn(strips[0], node => node.props?.className === 'orch-attach-thumb-button')
  assert(thumbs.length === 2, `expected two thumbnails in one row, saw ${thumbs.length}`)
  const chips = findAllIn(strips[0], node => String(node.props?.className ?? '').includes('orch-attach-chip'))
  assert(chips.length === 2, `expected two compact chips, saw ${chips.length}`)
  assert(chips.every(chip => !String(textIn(chip)).includes('one.png')
    && !String(textIn(chip)).includes('two.png')), 'a bubble chip renders visible file text')

  const style = findAllIn(rowClient.tree(), node => node.type === 'style')[0]
  const css = textIn(style)
  const row = /\.orch-bubble-attach \{([^}]*)\}/.exec(css)
  assert(row !== null, 'the attachment row has no style rule')
  assert(row[1].includes('display:flex') && row[1].includes('flex-wrap:wrap') && row[1].includes('gap:6px'),
    'the attachment row is not a wrapping flex row with a 6px gap')
  const chipRule = /\.orch-attach-chip \{([^}]*)\}/.exec(css)
  assert(chipRule !== null, 'the attachment chip has no style rule')
  assert(chipRule[1].includes('flex:0 0 auto'), 'an attachment chip can stretch in the row')
  assert(chipRule[1].includes('width:48px'), 'an attachment chip is not constrained to its thumbnail width')
})

/* ------------------------------------------------------ onboarding -- */

const emptyClient = await mountClient({ empty: true })
await emptyClient.settle()

await test('a fresh workspace thread starts its onboarding turn automatically', async () => {
  await emptyClient.settle()
  const request = emptyClient.calls.find(call => call.op === 'onboarding')
  assert(request !== undefined, 'a fresh workspace thread did not request onboarding')
  assert(request.threadId === 'th-1', `onboarding addressed the wrong thread: ${request.threadId}`)
  assert(request.sessionId === 'session-1', 'onboarding lost the on-screen session id')
  const done = findAllIn(emptyClient.tree(), node => node.props?.className === 'orch-msg')
  assert(done.length >= 1, 'the onboarding answer never rendered')
})

/* ------------------------------------------------------ composer size -- */

const composerClient = await mountClient()
await composerClient.settle()
const composerNode = () => findAllIn(
  composerClient.tree(),
  node => node.type === 'textarea' && node.props?.className === 'orch-input',
)[0]

await test('the composer starts compact and grows with multi-line input', async () => {
  const node = composerNode()
  assert(node !== undefined, 'the composer textarea is missing')
  assert(node.style.height === '48px', `the composer did not start compact: ${node.style.height}`)

  node.value = 'First line\nSecond line\nThird line'
  node.scrollHeight = 120
  node.props.onChange({ target: node })
  await composerClient.settle()

  const grown = composerNode()
  assert(parseInt(grown.style.height, 10) === 122, `the composer did not grow to its content: ${grown.style.height}`)
  assert(grown.dataset.clamped === 'false', 'a mid-size draft was marked as clamped')

  const style = findAllIn(composerClient.tree(), node => node.type === 'style')[0]
  const css = textIn(style)
  assert(css.includes('min-height:48px'), 'the compact composer height is not set')
  assert(css.includes('max-height:180px'), 'the composer has no maximum height')
  assert(css.includes('overflow-y:hidden'), 'the compact composer does not hide its overflow')
  assert(css.includes('resize:none'), 'the composer is still manually resizable')
  assert(css.includes('.orch-input[data-clamped="true"]'), 'the composer has no clamped state')
  assert(css.includes('overflow-y:auto'), 'the clamped composer does not scroll')
})

await test('the assistant reply column is centered', () => {
  const style = findAllIn(client.tree(), node => node.type === 'style')[0]
  const css = textIn(style)
  const assistant = /\.orch-msg\[data-role="assistant"\] \.orch-bubble \{([^}]*)\}/.exec(css)
  assert(assistant !== null, 'the assistant bubble has no style rule')
  assert(assistant[1].includes('align-self:stretch'), 'the assistant bubble does not stretch across the column')
  assert(assistant[1].includes('max-width:860px'), 'the assistant column has no width cap')
  assert(assistant[1].includes('margin:0 auto'), 'the assistant column is not centered')
  const row = /\.orch-msg \{([^}]*)\}/.exec(css)
  assert(row !== null, 'the message row has no style rule')
  assert(row[1].includes('padding:6px 28px'), 'the message row does not keep the wider gutter floor')
})

await test('the composer clamps at its maximum and scrolls internally', async () => {
  const node = composerNode()
  node.value = 'Long line\n'.repeat(40)
  node.scrollHeight = 500
  node.props.onChange({ target: node })
  await composerClient.settle()

  const clamped = composerNode()
  assert(parseInt(clamped.style.height, 10) === 180, `the composer passed its maximum: ${clamped.style.height}`)
  assert(clamped.dataset.clamped === 'true', 'the composer did not activate its scroll state')
})

await test('sending or clearing resets the composer to its compact height', async () => {
  const node = composerNode()
  node.value = ''
  node.scrollHeight = 500
  node.props.onChange({ target: node })
  await composerClient.settle()
  assert(parseInt(composerNode().style.height, 10) === 48, 'clearing did not reset the composer height')
  assert(composerNode().dataset.clamped === 'false', 'clearing left the composer clamped')

  const grown = composerNode()
  grown.value = 'A prompt that will be sent\nwith a second line'
  grown.scrollHeight = 140
  grown.props.onChange({ target: grown })
  await composerClient.settle()
  assert(parseInt(composerNode().style.height, 10) === 142, 'the second draft did not grow')
  composerClient.render()
  await composerClient.settle()
  const send = findAllIn(composerClient.tree(), node => node.props?.className === 'orch-send').at(-1)
  assert(send !== undefined, 'the send control is missing')
  send.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 40))
  composerClient.render()
  await composerClient.settle()
  assert(composerNode().value === '', 'sending did not clear the textarea value')
  assert(parseInt(composerNode().style.height, 10) === 48, 'sending did not reset the composer height')
  assert(composerNode().dataset.clamped === 'false', 'sending left the composer clamped')
})

/* ------------------------------------------------- code block cards -- */

const codeMessageText = [
  '### Worker prompt',
  '',
  'Here is the **worker prompt** for *this* task, with `inline code`.',
  '',
  '- First item',
  '- Second item',
  '',
  '1. One',
  '2. Two',
  '',
  'Here is the worker prompt you asked for:',
  '',
  '```text',
  'You are working in the orchestrator project.',
  '',
  '1. Read index.js.',
  '2. Fix the bug.',
  '```',
  '',
  'And a plain block:',
  '',
  '```',
  'plain text',
  '```',
].join('\n')
const codeClient = await mountClient({
  messages: [{
    id: 'm-code',
    role: 'assistant',
    text: codeMessageText,
    at: 1,
    provider: 'demo',
    model: 'demo-1',
  }],
})
await codeClient.settle()

await test('fenced prompts render as code cards with a header, label and copy button', () => {
  const cards = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code')
  assert(cards.length === 2, `expected two fenced code cards, saw ${cards.length}`)
  const heads = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-head')
  assert(heads.length === 2, `expected a header per code card, saw ${heads.length}`)
  const labels = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-lang').map(textIn)
  assert(labels.includes('code.prompt'), `the text fence is not labelled as a prompt: ${labels.join(',')}`)
  assert(labels.includes('code.block'), `the plain fence is not labelled as a code block: ${labels.join(',')}`)
  const buttons = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-copy')
  assert(buttons.length === 2, `expected a copy button per code card, saw ${buttons.length}`)
  assert(buttons.every(button => String(button.props?.['aria-label']).includes('action.copy')),
    'a code card has no Copy label')
  assert(buttons.every(button => String(textIn(button)).trim() === ''),
    'a code card Copy control renders visible text')
  assert(findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-copy-label').length === 0,
    'the code card Copy control still renders its label span')
  const pres = findAllIn(codeClient.tree(), node => node.type === 'pre')
  assert(pres.length === 2, `expected two code bodies, saw ${pres.length}`)
  assert(pres[0].props?.['data-language'] === 'text', 'the text fence lost its language')
  assert(String(textIn(pres[0])).includes('1. Read index.js.'), 'the prompt body is missing from the card')

  const style = findAllIn(codeClient.tree(), node => node.type === 'style')[0]
  const css = textIn(style)
  assert(css.includes('.orch-code-head'), 'the code card header has no style')
  assert(css.includes('white-space:pre-wrap'), 'the code body does not wrap long prompts')
  assert(css.includes('max-height:360px'), 'the code body has no scrollable height')
})

await test('Markdown headings, emphasis, inline code and lists render without raw markers', () => {
  const tree = codeClient.tree()
  const heading = findAllIn(tree, node => node.type === 'h3')[0]
  assert(heading !== undefined, '### did not render as an h3 element')
  assert(String(textIn(heading)) === 'Worker prompt', `the heading kept raw markers: ${textIn(heading)}`)
  assert(heading.props?.['data-level'] === '3', 'the heading lost its level')

  const strong = findAllIn(tree, node => node.type === 'strong').map(textIn)
  assert(strong.includes('worker prompt'), `bold text did not render as strong: ${strong.join(',')}`)
  const emphasis = findAllIn(tree, node => node.type === 'em').map(textIn)
  assert(emphasis.includes('this'), `italic text did not render as em: ${emphasis.join(',')}`)
  const inlineCodes = findAllIn(tree, node => node.type === 'code' && node.props?.className === 'orch-md-code').map(textIn)
  assert(inlineCodes.includes('inline code'), `inline code did not render as code: ${inlineCodes.join(',')}`)

  const bullets = findAllIn(tree, node => node.type === 'ul')
  assert(bullets.length === 1, `expected one bullet list, saw ${bullets.length}`)
  const bulletText = String(textIn(bullets[0]))
  assert(bulletText.includes('First item') && bulletText.includes('Second item'), 'the bullet items are missing')
  assert(bulletText.includes('*') === false && bulletText.includes('- ') === false, 'the bullet marker leaked into the DOM')
  const numbered = findAllIn(tree, node => node.type === 'ol')
  assert(numbered.length === 1, `expected one numbered list, saw ${numbered.length}`)
  const numberedText = String(textIn(numbered[0]))
  assert(numberedText.includes('One') && numberedText.includes('Two'), 'the numbered items are missing')

  const markdownText = findAllIn(tree, node => node.props?.className === 'orch-md').map(textIn).join('\n')
  assert(markdownText.includes('#') === false, `a raw heading marker leaked: ${markdownText}`)
  assert(markdownText.includes('*') === false, `a raw emphasis marker leaked: ${markdownText}`)
  assert(markdownText.includes('`') === false, `a raw inline-code marker leaked: ${markdownText}`)
  assert(findAllIn(tree, node => node.props?.className === 'orch-code').length === 2, 'the fenced Prompt cards stopped rendering')
})

await test('the code card Copy button copies the block and shows Copied feedback', async () => {
  let copied = ''
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { async writeText(value) { copied = value } } },
  })
  codeClient.render()
  await codeClient.settle()
  const button = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-copy')[0]
  assert(button !== undefined, 'the code card copy button is missing')
  button.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 25))
  codeClient.render()
  await codeClient.settle()
  assert(copied === 'You are working in the orchestrator project.\n\n1. Read index.js.\n2. Fix the bug.',
    `the copied prompt was wrong: ${JSON.stringify(copied)}`)
  const updated = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-copy')[0]
  assert(updated.props?.['aria-label'] === 'action.copied', 'the copy button gave no Copied feedback')
  assert(updated.props?.['aria-live'] === 'polite', 'the Copied feedback is not announced')
  assert(updated.props?.['data-state'] === 'done', 'the copied card did not enter its done state')
})

await test('a Prompt card offers Send to Worker and New Session beside Copy', () => {
  const cards = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code')
  assert(cards.length === 2, `expected two code cards, saw ${cards.length}`)
  const sendButtons = card => findAllIn(card, node => String(node.props?.className ?? '').includes('orch-code-send'))
  const promptButtons = sendButtons(cards[0])
  assert(promptButtons.length === 2, `expected two dispatch controls on the Prompt card, saw ${promptButtons.length}`)
  assert(promptButtons.some(button => button.props['aria-label'] === 'send.worker'), 'the Send to Worker control is missing')
  assert(promptButtons.some(button => button.props['aria-label'] === 'send.newSession'), 'the New Session control is missing')
  assert(promptButtons[0].props['aria-label'] === 'send.worker', 'the Send to Worker control has the wrong label')
  assert(String(textIn(promptButtons[0])).trim() === '', 'the primary dispatch button renders visible text')
  const head = findAllIn(cards[0], node => node.props?.className === 'orch-code-head')[0]
  assert(head !== undefined, 'the Prompt card has no header row')
  assert(findAllIn(head, node => node.props?.className === 'orch-code-copy').length === 1,
    'the Prompt card Copy control left the header row')
  assert(findAllIn(head, node => String(node.props?.className ?? '').includes('orch-code-send')).length === 2,
    'the dispatch controls left the Copy row')
  assert(sendButtons(cards[1]).length === 0, 'a plain code block offered a worker dispatch')
})

await test('hovering an icon control draws the tooltip above it', async () => {
  codeClient.render()
  await codeClient.settle()
  const root = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-root')[0]
  const button = findAllIn(codeClient.tree(), node => node.props?.['aria-label'] === 'send.worker')[0]
  assert(root !== undefined, 'the panel root is missing')
  assert(button !== undefined, 'the Send to Worker control is missing')
  assert(button.props['data-tip'] === 'send.workerHint', `unexpected tip: ${button.props['data-tip']}`)
  assert(button.props.title === undefined, 'the dispatch control still carries a native title')

  const anchor = {
    getAttribute: name => (name === 'data-tip' ? 'send.workerHint' : null),
    getBoundingClientRect: () => ({ left: 100, right: 140, top: 80, bottom: 100, width: 40, height: 20 }),
  }
  const event = { target: { closest: selector => (selector === '[data-tip]' ? anchor : null) } }
  root.props.onMouseOver(event)
  await codeClient.settle()
  const tooltip = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-tooltip')[0]
  assert(tooltip !== undefined, 'hovering an icon control drew no tooltip')
  assert(String(textIn(tooltip)) === 'send.workerHint', `unexpected tooltip text: ${textIn(tooltip)}`)
  assert(parseFloat(tooltip.props.style.top) < 80, 'the tooltip is not above the control')

  root.props.onMouseOut({ target: event.target })
  await codeClient.settle()
  assert(findAllIn(codeClient.tree(), node => node.props?.className === 'orch-tooltip').length === 0,
    'the tooltip survived mouseout')
})

await test('Send to Worker asks for inline approval before dispatching', async () => {
  const card = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code')[0]
  const primary = findAllIn(card, node => node.props?.['aria-label'] === 'send.worker')[0]
  assert(primary !== undefined, 'the Send to Worker button is missing')
  primary.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  codeClient.render()
  await codeClient.settle()

  const confirm = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-confirm')
  assert(confirm.length === 1, `expected one inline approval, saw ${confirm.length}`)
  const text = String(textIn(confirm[0]))
  assert(text.includes('send.confirmActive'), `the approval did not name the destination: ${text}`)
  assert(text.includes('Fix image attachments'), `the approval did not name the active Session: ${text}`)
  const buttons = findAllIn(confirm[0], node => node.props?.className === 'orch-btn')
  assert(buttons.some(button => String(textIn(button)).includes('send.approve')), 'Approve & Send is missing')
  assert(buttons.some(button => String(textIn(button)).includes('action.cancel')), 'Cancel is missing')
  assert(codeClient.promptSends.length === 0, 'the prompt was dispatched before approval')
})

await test('Cancel dismisses the approval without dispatching', async () => {
  const confirm = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-confirm')[0]
  const cancel = findAllIn(confirm, node => node.props?.className === 'orch-btn'
    && String(textIn(node)).includes('action.cancel'))[0]
  assert(cancel !== undefined, 'the Cancel button is missing')
  cancel.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  codeClient.render()
  await codeClient.settle()

  assert(findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-confirm').length === 0,
    'the approval stayed open after Cancel')
  assert(codeClient.promptSends.length === 0, 'Cancel dispatched the prompt anyway')
  assert(findAllIn(codeClient.tree(), node => String(node.props?.className ?? '').includes('orch-code-send')).length > 0,
    'Cancel did not restore the dispatch controls')
})

await test('Approve & Send dispatches to the active worker and shows the sent state', async () => {
  const card = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code')[0]
  findAllIn(card, node => node.props?.['aria-label'] === 'send.worker')[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  codeClient.render()
  await codeClient.settle()

  const confirm = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-confirm')[0]
  const approve = findAllIn(confirm, node => node.props?.className === 'orch-btn'
    && String(textIn(node)).includes('send.approve'))[0]
  assert(approve !== undefined, 'Approve & Send is missing')
  approve.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 30))
  codeClient.render()
  await codeClient.settle()

  assert(codeClient.promptSends.length === 1, `expected one dispatch, saw ${codeClient.promptSends.length}`)
  const request = codeClient.promptSends[0]
  assert(request.op === 'dispatch_prompt', `unexpected operation: ${request.op}`)
  assert(request.target === 'active', `unexpected target: ${request.target}`)
  assert(request.workspaceId === '/Users/demo/project', `unexpected workspace: ${request.workspaceId}`)
  assert(request.promptText === 'You are working in the orchestrator project.\n\n1. Read index.js.\n2. Fix the bug.',
    `unexpected prompt: ${JSON.stringify(request.promptText)}`)
  assert(request.sessionId === 'session-1', 'the on-screen worker was not named')

  const sent = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-sent')
  assert(sent.length === 1, `expected one sent state, saw ${sent.length}`)
  const sentText = String(textIn(sent[0]))
  assert(sentText.includes('send.sent'), `the sent state has no confirmation: ${sentText}`)
  assert(sentText.includes('Fix image attachments'), `the sent state did not name the Session: ${sentText}`)
  assert(sentText.includes('send.again'), 'the sent state offers no Send again action')

  const updatedCard = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code')[0]
  assert(findAllIn(updatedCard, node => String(node.props?.className ?? '').includes('orch-code-send')).length === 0,
    'the sent Prompt card still offers a duplicate dispatch')
})

await test('Send again re-enables the Prompt card dispatch controls', async () => {
  const again = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-link')[0]
  assert(again !== undefined, 'Send again is missing')
  again.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  codeClient.render()
  await codeClient.settle()

  assert(findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-sent').length === 0,
    'the sent state survived Send again')
  const card = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code')[0]
  assert(findAllIn(card, node => String(node.props?.className ?? '').includes('orch-code-send')).length === 2,
    'Send again did not restore both dispatch controls')
})

await test('New Session approval dispatches into a fresh session', async () => {
  const card = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code')[0]
  const secondary = findAllIn(card, node => node.props?.['aria-label'] === 'send.newSession')[0]
  assert(secondary !== undefined, 'the New Session control is missing')
  secondary.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  codeClient.render()
  await codeClient.settle()

  const confirm = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-confirm')[0]
  assert(String(textIn(confirm)).includes('send.confirmNew'), `unexpected new-session approval: ${textIn(confirm)}`)
  const approve = findAllIn(confirm, node => node.props?.className === 'orch-btn'
    && String(textIn(node)).includes('send.approve'))[0]
  approve.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 30))
  codeClient.render()
  await codeClient.settle()

  const request = codeClient.promptSends.at(-1)
  assert(request.target === 'new', `unexpected target: ${request.target}`)
  assert(codeClient.promptSends.length === 2, 'the new-session dispatch was not recorded')
  const sent = findAllIn(codeClient.tree(), node => node.props?.className === 'orch-code-sent')[0]
  assert(sent !== undefined, 'the new-session dispatch gave no sent state')
  assert(String(textIn(sent)).includes('New worker session'), 'the sent state did not name the fresh session')
})

/* ----------------------------------- large attachments and read readiness -- */

await test('two large screenshots are queued together and sent with full payloads', async () => {
  const largeClient = await mountClient()
  await largeClient.settle()
  const firstBytes = largeBytes(882 * 1024, 7)
  const secondBytes = largeBytes(1024 * 1024, 11)
  const input = findAllIn(largeClient.tree(), node => node.type === 'input' && node.props?.type === 'file')[0]
  input.props.onChange({
    target: {
      files: [
        fakeFile('first-shot.png', 'image/png', firstBytes),
        fakeFile('second-shot.png', 'image/png', secondBytes),
      ],
      value: '',
    },
  })
  await new Promise(resolve => setTimeout(resolve, 80))
  largeClient.render()
  await largeClient.settle()

  const chips = dockChips(largeClient.tree())
  assert(chips.length === 2, `expected two queued screenshots, saw ${chips.length}`)
  const thumbnails = findAllIn(largeClient.tree(), node => node.props?.className === 'orch-attach-thumb')
  assert(thumbnails.length === 2, `expected two thumbnails, saw ${thumbnails.length}`)
  for (const thumbnail of thumbnails) {
    const payload = String(thumbnail.props.src).split(',')[1] ?? ''
    assert(payload.length > 1_000_000, 'a queued screenshot has an empty data URL')
  }

  const textarea = findAllIn(largeClient.tree(), node => node.props?.className === 'orch-input')[0]
  textarea.props.onChange({ target: { value: 'compare the screenshots' } })
  await largeClient.settle()
  const send = findAllIn(largeClient.tree(), node => node.props?.className === 'orch-send').at(-1)
  assert(send.props.disabled === false, 'two finished screenshots could not be sent')
  send.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 60))
  largeClient.render()
  await largeClient.settle()

  const request = largeClient.sentMessages.at(-1)
  assert(request !== undefined, 'the two-screenshot message never reached the host')
  assert(Array.isArray(request.attachments) && request.attachments.length === 2,
    `expected two wire attachments, saw ${request.attachments?.length}`)
  const expected = new Map([
    ['first-shot.png', firstBytes.byteLength],
    ['second-shot.png', secondBytes.byteLength],
  ])
  for (const attachment of request.attachments) {
    assert(String(attachment.dataUrl).startsWith('data:image/png;base64,'),
      `${attachment.name} left without a data URL`)
    const payload = String(attachment.dataUrl).split(',')[1] ?? ''
    assert(payload !== '', `${attachment.name} sent an empty payload`)
    assert(Buffer.from(payload, 'base64').length === expected.get(attachment.name),
      `${attachment.name} sent ${Buffer.from(payload, 'base64').length} bytes instead of ${expected.get(attachment.name)}`)
  }
  assert(findAllIn(largeClient.tree(), node => node.props?.className === 'orch-error').length === 0,
    'a two-screenshot send produced an error banner')
})

await test('submitting while attachments are still reading waits for them', async () => {
  const slowClient = await mountClient()
  await slowClient.settle()
  let releaseFirst
  let releaseSecond
  const firstGate = new Promise((resolve) => { releaseFirst = resolve })
  const secondGate = new Promise((resolve) => { releaseSecond = resolve })

  const textarea = findAllIn(slowClient.tree(), node => node.props?.className === 'orch-input')[0]
  textarea.props.onChange({ target: { value: 'send while reading' } })
  await slowClient.settle()

  const input = findAllIn(slowClient.tree(), node => node.type === 'input' && node.props?.type === 'file')[0]
  input.props.onChange({
    target: {
      files: [
        gatedFile('slow-one.png', 'image/png', largeBytes(16 * 1024, 3), firstGate),
        gatedFile('slow-two.png', 'image/png', largeBytes(16 * 1024, 5), secondGate),
      ],
      value: '',
    },
  })
  await new Promise(resolve => setTimeout(resolve, 5))
  slowClient.render()
  await slowClient.settle()

  const preparing = findAllIn(slowClient.tree(), node => node.props?.className === 'orch-attach-preparing')
  assert(preparing.length === 1, 'the composer shows no preparing indicator')
  assert(String(textIn(preparing[0])).includes('attach.preparing'), 'the preparing indicator has no label')
  const send = findAllIn(slowClient.tree(), node => node.props?.className === 'orch-send').at(-1)
  assert(send.props.disabled === true, 'Send stayed enabled while attachments were still reading')
  assert(String(textIn(send)).includes('attach.preparingShort'), 'Send does not show that it is preparing')

  send.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 25))
  slowClient.render()
  await slowClient.settle()
  assert(slowClient.sentMessages.length === 0, 'Send fired before the attachment reads finished')

  releaseFirst()
  releaseSecond()
  await new Promise(resolve => setTimeout(resolve, 60))
  slowClient.render()
  await slowClient.settle()

  const request = slowClient.sentMessages.at(-1)
  assert(request !== undefined, 'the waiting send never reached the host')
  assert(request.attachments?.length === 2, `the waiting send carried ${request.attachments?.length} attachments`)
  for (const attachment of request.attachments) {
    const payload = String(attachment.dataUrl ?? '').split(',')[1] ?? ''
    assert(payload !== '', `${attachment.name} was sent with an empty payload`)
  }
  assert(findAllIn(slowClient.tree(), node => node.props?.className === 'orch-error').length === 0,
    'the waiting send produced an error banner')
})

await test('an empty file is refused by filename and never queued', async () => {
  const zeroClient = await mountClient()
  await zeroClient.settle()
  const input = findAllIn(zeroClient.tree(), node => node.type === 'input' && node.props?.type === 'file')[0]
  input.props.onChange({
    target: { files: [fakeFile('zero.png', 'image/png', new Uint8Array(0))], value: '' },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  zeroClient.render()
  await zeroClient.settle()

  assert(dockChips(zeroClient.tree()).length === 0,
    'a zero-byte file was queued')
  const error = findAllIn(zeroClient.tree(), node => node.props?.className === 'orch-error')[0]
  assert(error !== undefined, 'a zero-byte file produced no error')
  assert(String(textIn(error)).includes('attach.empty'), `unexpected error: ${textIn(error)}`)
  assert(String(textIn(error)).includes('zero.png'), `the error did not name the file: ${textIn(error)}`)
})

if (failures.length === 0) {
  process.stdout.write('\nall integration tests passed\n')
  process.exitCode = 0
} else {
  process.stdout.write(`\n${failures.length} integration test(s) failed\n`)
  for (const failure of failures) process.stdout.write(`  - ${failure}\n`)
  process.exitCode = 1
}
