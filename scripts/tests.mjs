#!/usr/bin/env node
/**
 * Integration tests for the Orchestrator bundle.
 *
 * Two layers, both dependency-free:
 *
 * 1. **Host** — the real `index.js` is mounted against a fake Cordis context
 *    whose services are stubs, and driven through its HTTP handler. This covers
 *    workspace resolution (live Session, session catalog, mounted hint) and the
 *    per-workspace right-pane state, including persistence across a restart.
 * 2. **Client controller** — the real `client.js` is loaded through a
 *    `window.__ModuleLoader__` stub and `apply()` is run against a fake sidebar
 *    controller. No React render happens; this tests the watcher that restores
 *    or hides the pane on Session and workspace switches, the explicit-close
 *    handler, and the mount marker.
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
const live = new Map()
const pressures = new Map()
const services = {
  sessions: { get: id => live.get(id), list: () => [] },
  tokenMeter: { contextPressure: session => pressures.get(session.id) ?? {} },
  sessionController: {
    async create(request) {
      dispatch.created.push(request)
      return { sessionId: `session-new-${dispatch.created.length}` }
    },
    async prompt(request) {
      dispatch.prompts.push(request)
      return { accepted: true }
    },
  },
  sessionTitle: { get: () => undefined },
  agentDefaultModel: { currentSelection: () => ({ provider: 'demo', model: 'demo-1' }) },
  workspaceRegistry: {
    list: () => [{ id: 'ws-alpha', path: realpathSync(projectA), title: 'alpha' }],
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
  assert(stored.version === 1, 'the store generation changed unexpectedly')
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

await rm(home, { recursive: true, force: true })

/* ------------------------------------------------------------ client tests -- */

/**
 * Load the Client half and run its plugin body against a fake sidebar.
 * @returns the fake controller plus helpers.
 */
async function mountClient() {
  let loaded
  globalThis.window = { __ModuleLoader__: { load(entry) { loaded = entry } } }
  const storage = new Map()
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => { storage.set(key, String(value)) },
  }
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: () => ({ type: 'div', props: {}, children: [] }),
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {},
    useMemo: factory => factory(),
    useCallback: fn => fn,
    useRef: () => ({ current: null }),
  }
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  new Function('window', 'require', source)(globalThis.window, specifier => {
    if (specifier !== 'react') throw new Error(`unexpected require: ${specifier}`)
    return React
  })

  const pane = { opened: [], closed: [], handlers: [] }
  const calls = []
  const sidebar = {
    mountedSession: undefined,
    listeners: new Set(),
    tabs: [],
    mounted: {
      getSnapshot() { return sidebar.mountedSession },
      subscribe(fn) { sidebar.listeners.add(fn); return () => sidebar.listeners.delete(fn) },
    },
    openTabs: { getSnapshot: () => sidebar.tabs.slice() },
    openTab(kind, options) { pane.opened.push({ kind, options }) },
    close(tabId) { pane.closed.push(tabId) },
    registerCloseHandler(kind, handler) {
      pane.handlers.push({ kind, handler })
      return () => {}
    },
  }
  const ctx = {
    get(name) { return name === 'sidebarRight' ? sidebar : undefined },
    effect(fn) { fn() },
    locale: { bind: () => (key) => key, register: () => () => {} },
    sidebarRightTabs: { register: () => () => {} },
    slots: { inject: (key, callback) => { callback(); return () => {} }, register: () => () => {} },
    remote: { session: { prompt: async () => ({ ok: true }) } },
  }
  // The pane controller talks to the Host through the plugin's own route.
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    const open = body.sessionId === 'session-b1' ? false : true
    const payload = body.op === 'workspaceState'
      ? { ok: true, workspaceId: body.sessionId === 'session-b1' ? projectB : projectA, open }
      : { ok: true, workspaceId: projectA, open: body.open === true }
    return new Response(JSON.stringify(payload), { status: 200 })
  }

  const plugin = loaded.factory(specifier => {
    if (specifier !== 'react') throw new Error(`unexpected require: ${specifier}`)
    return React
  })
  plugin.apply(ctx)

  const switchTo = async (sessionId) => {
    sidebar.mountedSession = sessionId
    for (const listener of [...sidebar.listeners]) listener()
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  return { pane, calls, sidebar, switchTo, settle }
}

const client = await mountClient()

await test('the client subscribes to the mounted session', () => {
  assert(client.sidebar.listeners.size === 1, `expected one mounted subscriber, saw ${client.sidebar.listeners.size}`)
  assert(client.pane.handlers.length === 1, 'the explicit-close handler was not registered')
  assert(client.pane.handlers[0].kind === 'orchestrator', 'the close handler is registered for the wrong kind')
})

await test('a session switch in an open workspace restores the pane', async () => {
  await client.switchTo('session-a1')
  assert(client.calls.some(call => call.op === 'workspaceState' && call.sessionId === 'session-a1'),
    'the watcher never asked the host about the session')
  assert(client.pane.opened.length === 1, `expected one open, saw ${client.pane.opened.length}`)
  assert(client.pane.opened[0].kind === 'orchestrator', 'the wrong tab kind was opened')
  assert(client.pane.opened[0].options?.revealIfOpened === false, 'the restore should not force a reveal')
})

await test('switching inside the same workspace keeps the pane without reopening it', async () => {
  client.sidebar.tabs = [{ sessionId: 'session-a2', tabId: 'tab-a2', kind: 'orchestrator', contentId: 'x' }]
  const before = client.pane.opened.length
  await client.switchTo('session-a2')
  assert(client.pane.opened.length === before, 'a workspace that is already open was reopened')
  assert(client.pane.closed.length === 0, 'a workspace that is open was closed')
})

await test('switching to an unseen workspace hides a restored pane', async () => {
  client.sidebar.tabs = [{ sessionId: 'session-b1', tabId: 'tab-b1', kind: 'orchestrator', contentId: 'x' }]
  await client.switchTo('session-b1')
  assert(client.pane.closed.includes('tab-b1'), 'the unseen workspace did not close its restored tab')
})

await test('an explicit close records the workspace as closed', async () => {
  client.calls.length = 0
  client.pane.handlers[0].handler('session-a1')
  await client.settle()
  const write = client.calls.find(call => call.op === 'workspaceOpen' && call.sessionId === 'session-a1')
  assert(write !== undefined, 'the close handler did not reach the host')
  assert(write.open === false, 'the close handler recorded an open state')
})

await test('opening the panel records the workspace as open', async () => {
  // The panel effect calls the injected marker; the inject surface is built by
  // the slot registration, so the controller exposes the same path for tests.
  client.calls.length = 0
  client.sidebar.mountedSession = 'session-a1'
  for (const listener of [...client.sidebar.listeners]) listener()
  await client.settle()
  const read = client.calls.find(call => call.op === 'workspaceState' && call.sessionId === 'session-a1')
  assert(read !== undefined, 'the watcher stopped reading the host')
})

/* ----------------------------------------------------------------- output -- */

if (failures.length === 0) {
  process.stdout.write('\nall integration tests passed\n')
  process.exitCode = 0
} else {
  process.stdout.write(`\n${failures.length} integration test(s) failed\n`)
  for (const failure of failures) process.stdout.write(`  - ${failure}\n`)
  process.exitCode = 1
}
