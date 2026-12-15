/**
 * Host half of the Orchestrator bundle.
 *
 * Owns everything the browser cannot: the durable thread store, the model calls
 * through `ctx.llm`, and the resolution of "which workspace is the left sidebar
 * showing right now" from the on-screen Session id the Client sends.
 *
 * The Client half renders into `sidebar.right.pane.tab` and talks to this half
 * over one private HTTP route (`/orchestrator`), because a profile plugin has no
 * generated Remote namespace of its own. The route is loopback-only in practice:
 * `ctx.webServer` binds one local interface and this plugin never enables a
 * remote authority.
 *
 * @module dsh-plugin-orchestrator
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'

/** Absolute route the Client half calls. */
const ROUTE_PATH = '/orchestrator'
/** Store generation written into the data file; older generations migrate on load. */
const STORE_VERSION = 2
/** Largest request body accepted, in bytes. */
const MAX_BODY_BYTES = 32_000_000
/** Cap on a single stored user message's length. */
const MAX_MESSAGE_CHARS = 24_000
/** Smallest output budget an Orchestrator turn will request. */
const MIN_OUTPUT_TOKENS = 8_192
/** Default output budget for one Orchestrator reply. */
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384
/** Automatic continuations after a max-output-token stop. */
const MAX_LENGTH_CONTINUATIONS = 3
/** The silent instruction appended after a truncated answer. */
const LENGTH_CONTINUATION_NUDGE = 'Continue seamlessly from the exact word where you stopped—do not repeat earlier sections.'
/** Defaults merged under the bundle row's `config`. */
const DEFAULT_CONFIG = { maxTokens: DEFAULT_MAX_OUTPUT_TOKENS, historyLimit: 30, contextThreshold: 70 }
/** Adapter effort ids in escalation order, used to map a default onto a model's allowed levels. */
const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Read-only subcommands of `git` the native inspection tool accepts. */
const GIT_COMMANDS = ['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files']
/** Model rounds per turn, including the final answer round. */
const MAX_TOOL_ROUNDS = 16
/** Tool calls allowed across one turn. */
const MAX_TOOL_CALLS = 24
/** Automatic continuations of any turn that stalled on an unfulfilled intent. */
const MAX_TURN_CONTINUATIONS = 3
/** A reply at or under this length is checked structurally for intent framing. */
const TURN_PREAMBLE_MAX_CHARS = 300
/** Actions whose future or progressive framing announces inspection work. */
const INSPECTION_ACTIONS = new Set([
  'check', 'look', 'inspect', 'read', 'search', 'find', 'locate', 'examine', 'review', 'scan',
  'explore', 'investigate', 'list', 'open', 'load', 'browse', 'gather', 'dig', 'analyze',
  'analyse', 'walk', 'verify', 'confirm', 'start', 'begin', 'map', 'trace', 'run', 'survey',
  'audit', 'enumerate', 'traverse', 'parse', 'page', 'skim', 'sift', 'scroll', 'navigate', 'go',
  'continue', 'proceed', 'pull', 'fetch', 'grab',
])
/** The visible user line that opens an onboarding turn. */
const ONBOARDING_USER_TEXT = 'Onboarding: brief me on this project.'
/** Headings an onboarding briefing must answer. */
const ONBOARDING_SECTIONS = ['overview', 'structure', 'entry points', 'how to run', 'next step']
/** Characters of one tool result that reach the model. */
const MAX_TOOL_RESULT_CHARS = 9_000
/** Wall-clock budget for one git inspection, in milliseconds. */
const GIT_TIMEOUT_MS = 8_000
/** Largest git output captured before truncation. */
const GIT_MAX_BYTES = 2_000_000
/** Sessions listed as recent project context. */
const RECENT_SESSION_LIMIT = 8
/** Messages quoted from the active session as its tail. */
const ACTIVE_TAIL_LIMIT = 4

/** Host services this plugin requires; everything else is read defensively. */
export const inject = ['webServer']

/**
 * Register the store, the model bridge, and the HTTP route.
 * @param ctx - Host context carrying `webServer` and, normally, `llm`.
 * @param config - the bundle row's `config` (`maxTokens`, `historyLimit`).
 */
export function apply(ctx, config) {
  const resolved = { ...DEFAULT_CONFIG, ...(isRecord(config) ? config : {}) }
  const log = ctx.logger('orchestrator')
  const store = createStore(ctx, log)
  const running = new Set()

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PATH,
    handler: (req, res) => {
      void respond(ctx, log, store, running, resolved, req, res).catch((error) => {
        log.warn('request failed: %s', error instanceof Error ? error.message : String(error))
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: messageOf(error) })
        else res.end()
      })
    },
  }), 'orchestrator: http route')
}

/* ------------------------------------------------------------------ HTTP -- */

/**
 * Dispatch one request to the operation it names.
 * @param ctx - Host context.
 * @param log - plugin logger.
 * @param store - thread store.
 * @param running - thread ids with a model call in flight.
 * @param config - resolved plugin config.
 * @param req - incoming request.
 * @param res - response to own.
 */
async function respond(ctx, log, store, running, config, req, res) {
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
    res.end()
    return
  }
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (url.pathname !== ROUTE_PATH && url.pathname !== `${ROUTE_PATH}/`) {
    sendJson(res, 404, { ok: false, error: 'unknown route' })
    return
  }
  const body = await readJson(req)
  const op = typeof body.op === 'string' ? body.op : ''
  const services = {
    llm: ctx.get('llm'),
    sessions: ctx.get('sessions'),
    sessionTitle: ctx.get('sessionTitle'),
    agentDefaultModel: ctx.get('agentDefaultModel'),
    workspaceRegistry: ctx.get('workspaceRegistry'),
    sessionQuery: ctx.get('sessionQuery'),
    tokenMeter: ctx.get('tokenMeter'),
    sessionController: ctx.get('sessionController'),
  }

  switch (op) {
    // `state` and `state.get` are accepted spellings of the same read.
    case 'state':
    case 'state.get':
    case 'bootstrap': {
      await store.load()
      const workspace = await resolveWorkspace(services, body.sessionId, body.activeSessionId)
      const workspaceThread = workspace === undefined
        ? null
        : toView(await ensureWorkspaceThread(store, workspace, defaultSelection(services), services.llm))
      sendJson(res, 200, {
        ok: true,
        workspace: workspace ?? null,
        workspaceThread,
        ideaThreads: listIdeaThreads(store),
        models: await modelCatalog(services.llm),
        defaults: defaultSelection(services),
        limits: { maxTokens: outputTokenBudget(config), historyLimit: config.historyLimit },
        paths: { projectsRoot: defaultProjectsRoot() },
        workspaceOpen: workspace === undefined ? false : store.isWorkspaceOpen(workspace.path),
        sessionContext: contextUsage(services, body.sessionId ?? body.activeSessionId),
        worker: resolveSessionSummary(services, body.sessionId ?? body.activeSessionId) ?? null,
        contextPercent: contextUsage(services, body.sessionId ?? body.activeSessionId)?.percent ?? null,
        contextThreshold: clampInteger(config.contextThreshold, 1, 100, DEFAULT_CONFIG.contextThreshold),
      })
      return
    }
    case 'dispatch': {
      if (typeof body.text !== 'string' || body.text.trim() === '') {
        sendJson(res, 400, { ok: false, error: 'empty prompt' })
        return
      }
      const attachments = Array.isArray(body.attachments) ? body.attachments : []
      const promptText = `${String(body.text).trim().slice(0, MAX_MESSAGE_CHARS)}${attachmentHandoff(store, attachments)}`
      const workspace = await resolveWorkspace(services, body.sessionId, body.activeSessionId)
      const usage = contextUsage(services, body.sessionId)
      const threshold = clampInteger(config.contextThreshold, 1, 100, DEFAULT_CONFIG.contextThreshold)
      const forced = body.newSession === true ? 'new' : body.newSession === false ? 'existing' : 'auto'
      const controller = services.sessionController
      if (controller === undefined) {
        sendJson(res, 503, { ok: false, error: 'the session controller is not mounted in this profile' })
        return
      }

      let routedTo = 'existing'
      let reason
      if (forced === 'new') {
        routedTo = 'new'
        reason = 'a new session was requested'
      } else if (forced === 'existing') {
        routedTo = 'existing'
        reason = 'the current session was requested'
      } else if (usage === null || usage.percent === null) {
        routedTo = workspace === undefined ? 'existing' : 'new'
        reason = 'context usage is unknown'
      } else if (usage.percent >= threshold) {
        routedTo = 'new'
        reason = `context is ${usage.percent}% full (threshold ${threshold}%)`
      } else {
        routedTo = 'existing'
        reason = `context is ${usage.percent}% full (below ${threshold}%)`
      }
      // A fresh session needs somewhere to live; without a workspace the prompt
      // stays in the current one and the reason says why.
      if (routedTo === 'new' && workspace === undefined) {
        routedTo = 'existing'
        reason = 'no workspace is open to start a new session in'
      }

      let targetSessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      try {
        if (routedTo === 'new') {
          const record = workspaceRecord(services, workspace.path)
          const created = await controller.create(record === undefined
            ? { cwd: workspace.path }
            : { workspaceId: record.id })
          targetSessionId = created.sessionId
        }
        await controller.prompt({
          requestId: randomUUID(),
          sessionId: targetSessionId,
          mode: 'queue',
          content: [{ type: 'text', text: promptText.trim() }],
        }, new AbortController().signal)
      } catch (error) {
        sendJson(res, 200, {
          ok: false,
          routedTo,
          sessionId: targetSessionId,
          contextPercent: usage?.percent ?? null,
          reason,
          error: messageOf(error),
        })
        return
      }
      sendJson(res, 200, {
        ok: true,
        routedTo,
        sessionId: targetSessionId,
        previousSessionId: typeof body.sessionId === 'string' ? body.sessionId : null,
        contextPercent: usage?.percent ?? null,
        contextWindow: usage?.contextWindow ?? null,
        pressureTokens: usage?.pressureTokens ?? null,
        threshold,
        reason,
        workspaceId: workspace?.path ?? null,
      })
      return
    }
    case 'dispatch_prompt': {
      const promptText = typeof body.promptText === 'string' ? body.promptText.trim() : ''
      if (promptText === '') {
        sendJson(res, 400, { ok: false, error: 'empty prompt' })
        return
      }
      const target = body.target === 'new' ? 'new' : body.target === 'active' ? 'active' : ''
      if (target === '') {
        sendJson(res, 400, { ok: false, error: 'target must be "active" or "new"' })
        return
      }
      // A Prompt card may only be dispatched to the workspace the panel shows;
      // naming another workspace never widens that scope.
      const workspace = await resolveWorkspaceById(services, body.workspaceId)
      if (workspace === undefined) {
        sendJson(res, 400, { ok: false, error: 'workspaceId does not match an open workspace' })
        return
      }
      const selected = await resolveWorkspace(services, body.sessionId, body.activeSessionId)
      if (selected !== undefined && selected.path !== workspace.path) {
        sendJson(res, 400, { ok: false, error: 'the prompt does not belong to the selected workspace' })
        return
      }
      const controller = services.sessionController
      if (controller === undefined) {
        sendJson(res, 503, { ok: false, error: 'the session controller is not mounted in this profile' })
        return
      }

      let sessionId
      if (target === 'active') {
        // The on-screen worker is the best reading of "active"; without one,
        // the most recently used Session in the workspace wins.
        sessionId = await resolveActiveWorkerSession(services, workspace, [body.sessionId, body.activeSessionId])
      }
      let created = false
      try {
        if (sessionId === undefined) {
          const record = workspaceRecord(services, workspace.path)
          const value = await controller.create(record === undefined
            ? { cwd: workspace.path }
            : { workspaceId: record.id })
          sessionId = value.sessionId
          created = true
        }
        await controller.prompt({
          requestId: randomUUID(),
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: promptText.slice(0, MAX_MESSAGE_CHARS) }],
        }, new AbortController().signal)
      } catch (error) {
        sendJson(res, 200, {
          ok: false,
          target,
          sessionId: sessionId ?? null,
          created,
          error: messageOf(error),
        })
        return
      }
      sendJson(res, 200, {
        ok: true,
        sessionId,
        sessionTitle: sessionTitleOf(services, sessionId, workspace.name),
        target,
        created,
        workspaceId: workspace.path,
      })
      return
    }
    case 'workspaceState': {
      await store.load()
      const workspace = await resolveWorkspace(services, body.sessionId, body.activeSessionId)
      if (workspace === undefined) {
        sendJson(res, 200, { ok: true, workspaceId: null, open: false })
        return
      }
      sendJson(res, 200, {
        ok: true,
        workspaceId: workspace.path,
        workspaceName: workspace.name,
        open: store.isWorkspaceOpen(workspace.path),
      })
      return
    }
    case 'workspaceOpen': {
      await store.load()
      const workspace = await resolveWorkspace(services, body.sessionId, body.activeSessionId)
      if (workspace === undefined) {
        sendJson(res, 200, { ok: false, error: 'no workspace is open for that session' })
        return
      }
      store.setWorkspaceOpen(workspace.path, body.open === true)
      await store.save()
      sendJson(res, 200, {
        ok: true,
        workspaceId: workspace.path,
        workspaceName: workspace.name,
        open: store.isWorkspaceOpen(workspace.path),
      })
      return
    }
    case 'workspaceThread': {
      await store.load()
      const workspace = await resolveWorkspace(services, body.sessionId, body.activeSessionId)
      if (workspace === undefined) {
        sendJson(res, 200, { ok: true, workspace: null, thread: null })
        return
      }
      const thread = await ensureWorkspaceThread(store, workspace, defaultSelection(services), services.llm)
      sendJson(res, 200, { ok: true, workspace, thread: toView(thread) })
      return
    }
    case 'getThread': {
      await store.load()
      const thread = store.thread(body.threadId)
      if (thread === undefined) {
        sendJson(res, 404, { ok: false, error: 'thread not found' })
        return
      }
      sendJson(res, 200, { ok: true, thread: toView(thread) })
      return
    }
    case 'createWorkspace': {
      await store.load()
      const thread = store.thread(body.threadId)
      if (thread === undefined) {
        sendJson(res, 404, { ok: false, error: 'thread not found' })
        return
      }
      const outcome = await createProjectWorkspace(ctx, store, thread, body, services)
      if (outcome.ok === false) {
        sendJson(res, 200, { ok: false, error: outcome.error })
        return
      }
      sendJson(res, 200, {
        ok: true,
        workspace: outcome.workspace,
        thread: toView(outcome.thread),
        ideaThreads: listIdeaThreads(store),
      })
      return
    }
    case 'createIdea': {      await store.load()
      const thread = await createIdeaThread(store, defaultSelection(services), body.title, services.llm)
      await store.save()
      sendJson(res, 200, { ok: true, thread: toView(thread), ideaThreads: listIdeaThreads(store) })
      return
    }
    case 'renameThread': {
      await store.load()
      const thread = store.thread(body.threadId)
      if (thread === undefined) {
        sendJson(res, 404, { ok: false, error: 'thread not found' })
        return
      }
      thread.title = normalizeTitle(body.title, thread.title)
      thread.updatedAt = Date.now()
      await store.save()
      sendJson(res, 200, { ok: true, thread: toView(thread), ideaThreads: listIdeaThreads(store) })
      return
    }
    case 'deleteThread': {
      await store.load()
      const removed = store.remove(body.threadId)
      await store.save()
      sendJson(res, 200, { ok: true, removed, ideaThreads: listIdeaThreads(store) })
      return
    }
    case 'setModel': {
      await store.load()
      const thread = store.thread(body.threadId)
      if (thread === undefined) {
        sendJson(res, 404, { ok: false, error: 'thread not found' })
        return
      }
      if (typeof body.provider !== 'string' || typeof body.model !== 'string') {
        sendJson(res, 400, { ok: false, error: 'provider and model are required' })
        return
      }
      thread.provider = body.provider
      thread.model = body.model
      thread.effort = await normalizeEffort(services.llm, body.provider, body.model, thread.effort ?? '')
      thread.updatedAt = Date.now()
      await store.save()
      sendJson(res, 200, { ok: true, thread: toView(thread) })
      return
    }
    case 'setEffort': {
      await store.load()
      const thread = store.thread(body.threadId)
      if (thread === undefined) {
        sendJson(res, 404, { ok: false, error: 'thread not found' })
        return
      }
      if (typeof body.effort !== 'string') {
        sendJson(res, 400, { ok: false, error: 'effort must be a string' })
        return
      }
      const effort = body.effort.trim()
      if (effort !== '') {
        const selection = threadSelection(thread, services)
        const reasoning = await resolveModelReasoning(services.llm, selection.provider, selection.model)
        if (reasoning === undefined || reasoning.efforts.some(entry => entry.id === effort) === false) {
          sendJson(res, 400, { ok: false, error: 'the selected model does not support that reasoning effort' })
          return
        }
      }
      thread.effort = effort
      thread.updatedAt = Date.now()
      await store.save()
      sendJson(res, 200, { ok: true, thread: toView(thread) })
      return
    }
    case 'compact': {
      await store.load()
      const thread = store.thread(body.threadId)
      if (thread === undefined) {
        sendJson(res, 404, { ok: false, error: 'thread not found' })
        return
      }
      const result = await compactThread(services.llm, thread, config)
      await store.save()
      sendJson(res, 200, { ok: true, thread: toView(thread), summary: result })
      return
    }
    case 'promote': {
      await store.load()
      const thread = store.thread(body.threadId)
      if (thread === undefined) {
        sendJson(res, 404, { ok: false, error: 'thread not found' })
        return
      }
      const workspace = await resolveWorkspace(services, body.sessionId, body.activeSessionId)
      if (workspace === undefined) {
        sendJson(res, 200, { ok: false, error: 'no workspace is open in the left sidebar' })
        return
      }
      const target = await ensureWorkspaceThread(store, workspace, defaultSelection(services), services.llm)
      const summary = await summarizeIdea(services.llm, thread, config)
      const now = Date.now()
      target.messages.push({
        id: `m_${randomUUID()}`,
        role: 'user',
        text: `Promoted from idea "${thread.title}":\n\n${summary}`,
        at: now,
        source: 'promoted-idea',
        sourceThreadId: thread.id,
      })
      target.updatedAt = now
      if (target.messages.length === 1) target.title = workspace.name
      await store.save()
      sendJson(res, 200, { ok: true, thread: toView(target), workspace, ideaThreads: listIdeaThreads(store) })
      return
    }
    case 'onboarding': {
      await store.load()
      const thread = store.thread(body.threadId)
      if (thread === undefined) {
        sendJson(res, 404, { ok: false, error: 'thread not found' })
        return
      }
      if (running.has(thread.id)) {
        sendJson(res, 409, { ok: false, error: 'the orchestrator is still answering this thread' })
        return
      }
      if (thread.mode !== 'workspace') {
        sendJson(res, 400, { ok: false, error: 'onboarding is only available in a workspace thread' })
        return
      }
      if (thread.messages.length > 0) {
        sendJson(res, 409, { ok: false, error: 'this thread already has messages; onboarding only opens a fresh thread' })
        return
      }
      const workspace = await resolveWorkspace(services, body.sessionId, body.activeSessionId)
      if (workspace === undefined) {
        sendJson(res, 409, { ok: false, error: 'no workspace is open to onboard' })
        return
      }
      await streamReply(ctx, log, store, running, config, services, thread, body, ONBOARDING_USER_TEXT, res, {
        appendUser: true,
        attachments: [],
        onboarding: true,
      })
      return
    }
    case 'send': {
      await store.load()
      const thread = store.thread(body.threadId)
      if (thread === undefined) {
        sendJson(res, 404, { ok: false, error: 'thread not found' })
        return
      }
      if (running.has(thread.id)) {
        sendJson(res, 409, { ok: false, error: 'the orchestrator is still answering this thread' })
        return
      }
      const text = typeof body.text === 'string' ? body.text.trim().slice(0, MAX_MESSAGE_CHARS) : ''
      const incomingAttachments = Array.isArray(body.attachments) ? body.attachments : []
      if (text === '' && incomingAttachments.length === 0) {
        sendJson(res, 400, { ok: false, error: 'empty message' })
        return
      }
      let attachments = []
      try {
        attachments = await saveAttachments(store, ctx, incomingAttachments)
      } catch (error) {
        sendJson(res, 400, { ok: false, error: messageOf(error) })
        return
      }
      // An image can stand alone. Keep a short transcript line so history turns
      // and title derivation still have a user message to anchor to.
      const promptText = text === '' ? 'See the attached files.' : text
      await streamReply(ctx, log, store, running, config, services, thread, body, promptText, res, {
        appendUser: true,
        attachments,
      })
      return
    }
    case 'thread.clear': {
      await store.load()
      const thread = store.thread(body.threadId)
      if (thread === undefined) {
        sendJson(res, 404, { ok: false, error: 'thread not found' })
        return
      }
      const cleared = await clearThreadMessages(store, thread)
      thread.summary = ''
      thread.updatedAt = Date.now()
      await store.save()
      sendJson(res, 200, { ok: true, cleared, thread: toView(thread), ideaThreads: listIdeaThreads(store) })
      return
    }
    case 'regenerate': {
      await store.load()
      const thread = store.thread(body.threadId)
      if (thread === undefined) {
        sendJson(res, 404, { ok: false, error: 'thread not found' })
        return
      }
      if (running.has(thread.id)) {
        sendJson(res, 409, { ok: false, error: 'the orchestrator is still answering this thread' })
        return
      }
      // A regenerate drops the answer it replaces, so the retried prompt is
      // never duplicated in the transcript.
      while (thread.messages.length > 0 && thread.messages[thread.messages.length - 1].role === 'assistant') {
        thread.messages.pop()
      }
      const lastUser = [...thread.messages].reverse().find(message => message.role === 'user')
      if (lastUser === undefined) {
        sendJson(res, 400, { ok: false, error: 'this thread has no prompt to regenerate' })
        return
      }
      await streamReply(ctx, log, store, running, config, services, thread, body, lastUser.text, res, {
        appendUser: false,
        attachments: Array.isArray(lastUser.attachments) ? lastUser.attachments : [],
        onboarding: lastUser.source === 'onboarding',
      })
      return
    }
    default:
      sendJson(res, 400, { ok: false, error: `unknown operation "${op}"` })
  }
}

/**
 * Run one model call for a thread and stream it back as NDJSON.
 * @param ctx - Host context.
 * @param log - plugin logger.
 * @param store - thread store.
 * @param running - in-flight thread ids.
 * @param config - resolved plugin config.
 * @param services - lazily read Host services.
 * @param thread - the thread being answered.
 * @param body - request payload.
 * @param text - validated user text.
 * @param res - response to own.
 */
async function streamReply(ctx, log, store, running, config, services, thread, body, text, res, options = {}) {
  const appendUser = options.appendUser !== false
  const llm = services.llm
  if (llm === undefined) {
    sendJson(res, 503, { ok: false, error: 'the llm service is not mounted in this profile' })
    return
  }
  const workspace = thread.mode === 'workspace'
    ? await resolveWorkspace(services, body.sessionId, body.activeSessionId)
    : undefined
  const worker = resolveSessionSummary(services, body.sessionId)
  const selection = threadSelection(thread, services)

  running.add(thread.id)
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    'x-accel-buffering': 'no',
  })
  const emit = (value) => {
    if (res.writableEnded === false) res.write(`${JSON.stringify(value)}\n`)
  }
  const abort = new AbortController()
  res.on('close', () => {
    if (res.writableEnded === false) abort.abort()
  })

  const now = Date.now()
  let userMessage
  if (appendUser) {
    userMessage = {
      id: `m_${randomUUID()}`,
      role: 'user',
      text,
      at: now,
      ...(options.onboarding === true ? { source: 'onboarding' } : {}),
      ...(workspace === undefined ? {} : { workspacePath: workspace.path }),
      ...(Array.isArray(options.attachments) && options.attachments.length > 0
        ? { attachments: options.attachments }
        : {}),
    }
    thread.messages.push(userMessage)
    thread.updatedAt = now
  } else {
    userMessage = [...thread.messages].reverse().find(message => message.role === 'user')
    if (userMessage === undefined) {
      sendJson(res, 400, { ok: false, error: 'this thread has no prompt to regenerate' })
      return
    }
  }
  emit({
    type: 'accepted',
    userMessage: toMessage(userMessage),
    regenerated: appendUser === false,
    thread: toView(thread),
  })

  let answer = ''
  let failure
  try {
    const turn = await runOrchestratorTurn({
      llm,
      thread,
      selection,
      workspace,
      worker,
      services,
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      config,
      emit,
      attachments: Array.isArray(options.attachments) ? options.attachments : [],
      onboarding: options.onboarding === true,
      signal: abort.signal,
    })
    answer = turn.text
    failure = turn.failure
  } catch (error) {
    failure = { message: messageOf(error) }
  } finally {
    running.delete(thread.id)
  }

  const trimmed = answer.trim()
  if (trimmed !== '') {
    const assistantMessage = {
      id: `m_${randomUUID()}`,
      role: 'assistant',
      text: answer,
      at: Date.now(),
      provider: selection.provider,
      model: selection.model,
      ...(failure === undefined ? {} : { interrupted: true }),
    }
    thread.messages.push(assistantMessage)
    thread.updatedAt = assistantMessage.at
    if (thread.title === 'New idea' || thread.title === '') thread.title = deriveTitle(trimmed)
    await store.save().catch((error) => log.warn('store write failed: %s', messageOf(error)))
    emit({ type: 'done', message: toMessage(assistantMessage), thread: toView(thread) })
  } else {
    await store.save().catch(() => {})
    emit({
      type: 'failed',
      error: failure?.message ?? 'the model returned no text',
      code: failure?.code,
      thread: toView(thread),
    })
  }
  res.end()
}

/**
 * Effective output token budget for one Orchestrator reply.
 * @param config - resolved plugin config.
 * @returns at least `MIN_OUTPUT_TOKENS`, defaulting to the ample ceiling.
 */
function outputTokenBudget(config) {
  return Math.max(MIN_OUTPUT_TOKENS, Number(config?.maxTokens) || DEFAULT_MAX_OUTPUT_TOKENS)
}

/**
 * Whether a finish reason means the provider exhausted the output budget.
 * DSH normalizes `length` to `max-tokens`; accept the raw spellings too.
 * @param finish - terminal finish reason.
 * @returns whether the response was cut by the output limit.
 */
function isOutputLimitFinish(finish) {
  const kind = typeof finish?.kind === 'string' ? finish.kind : ''
  return kind === 'max-tokens' || kind === 'max_tokens' || kind === 'length'
}

/**
 * Join assistant text across an output-token stop without a paragraph break.
 * @param before - text already delivered.
 * @param after - continuation text.
 * @returns the seamlessly stitched text.
 */
function stitchText(before, after) {
  const left = String(before ?? '')
  const right = String(after ?? '')
  if (left === '') return right
  if (right === '') return left
  // A model that repeats the tail despite the nudge must not duplicate it.
  const overlapLimit = Math.min(left.length, right.length, 200)
  for (let length = overlapLimit; length >= 12; length -= 1) {
    if (left.slice(-length) === right.slice(0, length)) return left + right.slice(length)
  }
  if (/\s$/.test(left) || /^\s/.test(right)) return left + right
  // A complete sentence followed by a new one needs a space; a mid-word cut
  // must concatenate exactly.
  if (/[.!?;:,]$/.test(left) && /^[A-Za-z0-9]/.test(right)) return `${left} ${right}`
  return left + right
}

/* ---------------------------------------------------------------- models -- */

/**
 * Normalize one exact model's reasoning metadata from the Host adapter.
 * @param llm - the `llm` service, when mounted.
 * @param provider - provider route id.
 * @param model - exact model id.
 * @returns `{ efforts, defaultEffort? }`, or undefined when the model cannot select an effort.
 */
async function resolveModelReasoning(llm, provider, model) {
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return undefined
  try {
    const info = await llm.resolveModelInfo(provider, model)
    const reasoning = isRecord(info) ? info.reasoning : undefined
    if (isRecord(reasoning) === false || Array.isArray(reasoning.efforts) === false) return undefined
    const efforts = reasoning.efforts
      .filter(effort => isRecord(effort) && typeof effort.id === 'string' && effort.id !== '')
      .map(effort => ({
        id: effort.id,
        name: firstString(effort.name) ?? effort.id,
        ...(firstString(effort.description) ? { description: firstString(effort.description) } : {}),
      }))
    if (efforts.length === 0) return undefined
    const defaultEffort = firstString(reasoning.defaultEffort)
    return { efforts, ...(defaultEffort ? { defaultEffort } : {}) }
  } catch {
    return undefined
  }
}

/**
 * Map one effort value onto a model's allowed levels.
 *
 * An empty value means omit the request field. A non-empty value is kept when
 * the model offers it, otherwise it maps to the closest offered level, or to
 * the adapter default when the id is not in the common escalation order.
 * @param llm - the `llm` service, when mounted.
 * @param provider - provider route id.
 * @param model - exact model id.
 * @param effort - requested effort id, or empty for omit.
 * @returns the allowed effort id, or empty for omit.
 */
async function normalizeEffort(llm, provider, model, effort) {
  const requested = typeof effort === 'string' ? effort.trim() : ''
  if (requested === '') return ''
  const reasoning = await resolveModelReasoning(llm, provider, model)
  if (reasoning === undefined) return ''
  const ids = reasoning.efforts.map(entry => entry.id)
  if (ids.includes(requested)) return requested
  const target = EFFORT_ORDER.indexOf(requested)
  if (target >= 0) {
    let closest
    let bestDistance = Infinity
    for (const id of ids) {
      const index = EFFORT_ORDER.indexOf(id)
      if (index < 0) continue
      const distance = Math.abs(index - target)
      if (distance < bestDistance) {
        closest = id
        bestDistance = distance
      }
    }
    if (closest !== undefined) return closest
  }
  if (reasoning.defaultEffort !== undefined && ids.includes(reasoning.defaultEffort)) return reasoning.defaultEffort
  return ''
}

/**
 * Read the configured provider/model catalog.
 * @param llm - the `llm` service, when mounted.
 * @returns provider groups with their advertised models and exact effort capabilities.
 */
async function modelCatalog(llm) {
  if (llm === undefined) return []
  const providers = safeCall(() => llm.listProviders()) ?? []
  const groups = []
  for (const provider of providers) {
    const models = await Promise.resolve()
      .then(() => llm.listModels(provider.id))
      .then(list => Array.isArray(list) ? list : [])
      .catch(() => [])
    const entries = await Promise.all(models.map(async model => {
      const reasoning = await resolveModelReasoning(llm, provider.id, model.id)
      return {
        id: model.id,
        name: model.name ?? model.id,
        ...(typeof model.description === 'string' ? { description: model.description } : {}),
        ...(reasoning === undefined ? {} : { reasoning }),
      }
    }))
    groups.push({
      id: provider.id,
      name: provider.name ?? provider.id,
      models: entries,
    })
  }
  return groups
}

/**
 * The deployment default selection, when the service exposes one.
 * @param services - lazily read Host services.
 * @returns provider, model, and optional reasoning effort, possibly empty.
 */
function defaultSelection(services) {
  const selection = safeCall(() => services.agentDefaultModel?.currentSelection()) ?? {}
  const provider = firstString(selection.provider, selection.providerId, selection.providerID)
  const model = firstString(selection.model, selection.modelId, selection.modelID)
  const effort = firstString(selection.reasoningEffort, selection.reasoning_effort, selection.effort) ?? ''
  return { provider, model, effort }
}

/**
 * The selection a thread uses, falling back to the deployment default.
 * @param thread - thread record.
 * @param services - lazily read Host services.
 * @returns the effective provider, model, and effort ids.
 */
function threadSelection(thread, services) {
  const fallback = defaultSelection(services)
  return {
    provider: thread.provider || fallback.provider,
    model: thread.model || fallback.model,
    effort: typeof thread.effort === 'string' ? thread.effort : '',
  }
}

/* -------------------------------------------------------------- workspace -- */

/**
 * Resolve the workspace the left sidebar is showing from the on-screen Session.
 *
 * Resolution runs on every state request, so a cold launch that renders the
 * panel before the Session is live still lands on the already-open workspace.
 * @param services - lazily read Host services.
 * @param sessionId - the Session id the Client half reports.
 * @param activeSessionId - optional id from `sidebarRight.mounted`.
 * @returns the workspace identity, or undefined when it cannot be resolved.
 */
async function resolveWorkspace(services, sessionId, activeSessionId) {
  // The on-screen Session is preferred, then the hint the Client reports from
  // `sidebarRight.mounted`. A cold launch can render the panel before the Host
  // has materialized the Session, so the persisted catalog fills the gap.
  const candidates = [sessionId, activeSessionId].filter(value => typeof value === 'string' && value !== '')
  for (const candidate of candidates) {
    const found = await sessionDirectory(services, candidate)
    if (found === undefined) continue
    // Canonical, so a session cwd reached through a symlink (`/var` on macOS)
    // and a registry path that is already real produce one stable key.
    const path = safeRealpath(found)
    const registered = safeCall(() => services.workspaceRegistry?.list())
    const known = Array.isArray(registered)
      ? registered.find(entry => entry?.path === path || safeRealpath(entry?.path ?? '') === path)
      : undefined
    return {
      key: path,
      path,
      name: firstString(known?.title) ?? basename(path) ?? path,
    }
  }
  return undefined
}

/**
 * Read one Session's working directory from the live store, falling back to the
 * persisted catalog while the Session is still opening.
 * @param services - lazily read Host services.
 * @param sessionId - Session to inspect.
 * @returns the absolute directory, or undefined.
 */
async function sessionDirectory(services, sessionId) {
  const session = safeCall(() => services.sessions?.get(sessionId))
  const live = firstString(session?.header?.cwd, session?.cwd)
  if (live !== undefined) return live
  const query = services.sessionQuery
  if (query === undefined || typeof query.listSessions !== 'function') return undefined
  try {
    const records = await query.listSessions()
    if (Array.isArray(records) === false) return undefined
    const record = records.find(entry => String(entry?.header?.id) === sessionId)
    return firstString(record?.header?.cwd)
  } catch {
    return undefined
  }
}

/**
 * Resolve the workspace a dispatch names, by registry identity or directory.
 *
 * The id may be the durable `WorkspaceId` the registry assigns or the canonical
 * directory the Client already holds. A profile that mounts no registry rows can
 * still dispatch by an existing absolute directory; the selected-workspace check
 * in the caller narrows that to the workspace actually on screen.
 * @param services - lazily read Host services.
 * @param workspaceId - registry id or workspace directory from the Client.
 * @returns the resolved workspace, or undefined when it cannot be resolved.
 */
async function resolveWorkspaceById(services, workspaceId) {
  if (typeof workspaceId !== 'string' || workspaceId.trim() === '') return undefined
  const requested = workspaceId.trim()
  const registered = safeCall(() => services.workspaceRegistry?.list())
  const entries = Array.isArray(registered) ? registered : []
  const known = entries.find(entry => String(entry?.id) === requested)
    ?? entries.find(entry => typeof entry?.path === 'string'
      && (entry.path === requested || safeRealpath(entry.path) === safeRealpath(requested)))
  if (known !== undefined) {
    const path = typeof known.path === 'string' ? safeRealpath(known.path) : ''
    if (path === '') return undefined
    return {
      key: path,
      path,
      name: firstString(known.title) ?? basename(path) ?? path,
      registryId: firstString(known.id),
    }
  }
  if (isAbsolute(requested) === false) return undefined
  const path = safeRealpath(requested)
  try {
    if (!statSync(path).isDirectory()) return undefined
  } catch {
    return undefined
  }
  return { key: path, path, name: basename(path) ?? path, registryId: undefined }
}

/**
 * Pick the worker Session a dispatch should join.
 *
 * The on-screen Session the Client reports wins when its directory is the
 * workspace, because that is the session the user is watching. Failing that,
 * `ctx.sessionController.list` returns Sessions ordered by activity, so the
 * first workspace match is the most recently used one. The durable workspace
 * account is the last fallback for a profile without a Session list.
 * @param services - lazily read Host services.
 * @param workspace - the resolved target workspace.
 * @param hints - Client-reported Session ids, best first.
 * @returns the active Session id, or undefined when the workspace has none.
 */
async function resolveActiveWorkerSession(services, workspace, hints) {
  const seen = new Set()
  for (const hint of hints) {
    if (typeof hint !== 'string' || hint === '' || seen.has(hint)) continue
    seen.add(hint)
    const found = await sessionDirectory(services, hint)
    if (found !== undefined && safeRealpath(found) === workspace.path) return hint
  }
  const controller = services.sessionController
  if (controller !== undefined && typeof controller.list === 'function') {
    try {
      const value = await controller.list({}, new AbortController().signal)
      const items = Array.isArray(value?.items) ? value.items : []
      for (const item of items) {
        const id = firstString(item?.sessionId, item?.id)
        if (id === undefined || seen.has(id)) continue
        seen.add(id)
        const cwd = firstString(item?.cwd)
        if (cwd === undefined || safeRealpath(cwd) !== workspace.path) continue
        return id
      }
    } catch {
      // An unmounted list or a failed read falls through to the workspace account.
    }
  }
  const record = workspaceRecord(services, workspace.path)
  for (const id of Array.isArray(record?.sessionIds) ? record.sessionIds : []) {
    if (typeof id !== 'string' || id === '' || seen.has(id)) continue
    seen.add(id)
    const found = await sessionDirectory(services, id)
    if (found !== undefined && safeRealpath(found) === workspace.path) return id
  }
  return undefined
}

/**
 * Read one Session's display title, falling back to the workspace name.
 * @param services - lazily read Host services.
 * @param sessionId - Session to describe.
 * @param fallback - title used when the Session is cold or still untitled.
 * @returns a non-empty title.
 */
function sessionTitleOf(services, sessionId, fallback) {
  const session = safeCall(() => services.sessions?.get(sessionId))
  if (session === undefined || session === null) return fallback
  return firstString(safeCall(() => services.sessionTitle?.get(session)?.title)) ?? fallback
}

/**
 * A compact, model-readable account of the worker Session on screen.
 * @param services - lazily read Host services.
 * @param sessionId - the Session id the Client half reports.
 * @returns the summary, or undefined when the Session is unknown.
 */
function resolveSessionSummary(services, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const session = safeCall(() => services.sessions?.get(sessionId))
  if (session === undefined || session === null) return undefined
  const title = firstString(safeCall(() => services.sessionTitle?.get(session)?.title))
  return {
    id: sessionId,
    title: title ?? 'Untitled session',
    cwd: firstString(session.header?.cwd),
  }
}

/* ----------------------------------------------------------- attachments -- */

/** Directory under the plugin store that holds uploaded bytes. */
const ATTACHMENT_DIR = 'attachments'
/** Largest single attachment accepted, before base64 expansion. */
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024
/** Attachments allowed on one message. */
const MAX_ATTACHMENTS = 6
/** Characters of one text attachment included in the model turn. */
const MAX_ATTACHMENT_TEXT_CHARS = 20_000
/** Characters of all text attachments included in one model turn. */
const MAX_ATTACHMENT_TEXT_TOTAL = 40_000

/** Media types treated as images for multimodal blocks. */
const IMAGE_MIME_PATTERN = /^image\/(png|jpeg|jpg|webp|gif)$/i
/** Extensions the model receives inline rather than as a path reference. */
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.csv', '.tsv',
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.scss', '.sass', '.html', '.htm', '.xml', '.svg',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.php',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.sql', '.log', '.env', '.gitignore', '.dockerfile', '.tex',
])

/**
 * Whether a media type names an image the model can read.
 * @param mimeType - declared media type.
 * @returns whether it is a supported image type.
 */
function isImageMime(mimeType) {
  return typeof mimeType === 'string' && IMAGE_MIME_PATTERN.test(mimeType)
}

/**
 * Whether a file's text should be inlined into the model turn.
 * @param name - display filename.
 * @param mimeType - declared media type.
 * @returns whether the contents are treated as text.
 */
function isTextAttachment(name, mimeType) {
  if (typeof mimeType === 'string' && /^text\//i.test(mimeType)) return true
  if (typeof mimeType === 'string' && /\/(json|xml|yaml|x-sh|javascript|typescript)/i.test(mimeType)) return true
  const lower = String(name ?? '').toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot >= 0 && TEXT_EXTENSIONS.has(lower.slice(dot))
}

/**
 * Reduce a browser-supplied name to one safe display and file name.
 * @param value - proposed name.
 * @returns a basename without traversal or control characters.
 */
function sanitizeAttachmentName(value) {
  const base = String(value ?? '').split(/[\\/]/).pop() ?? ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').replace(/^\.+/, '').trim()
  if (cleaned === '') return 'attachment'
  return cleaned.slice(0, 120)
}

/**
 * Extract the base64 bytes from either wire field.
 *
 * `data` and `dataUrl` may each carry raw base64 or a complete data URL; the
 * Client sends images as the latter and other files as the former, but a field
 * mix-up or an older queue shape must not decode to nothing. Whitespace and the
 * `;base64,` prefix are tolerated.
 * @param item - one wire attachment.
 * @returns the first non-empty base64 payload, or an empty string.
 */
function attachmentBase64(item) {
  for (const value of [item.data, item.dataUrl]) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed === '') continue
    const comma = trimmed.startsWith('data:') ? trimmed.indexOf(',') : -1
    const payload = (comma >= 0 ? trimmed.slice(comma + 1) : trimmed).replace(/\s+/g, '')
    if (payload !== '') return payload
  }
  return ''
}

/**
 * Persist one message's attachments inside the plugin's own store.
 *
 * Images also become durable references through `ctx.attachments`, which is what
 * lets the model see them; every file keeps a copy under the plugin directory so
 * the UI and the worker session can reach it. Nothing is written inside a user
 * workspace.
 * @param store - thread store owning the attachments directory.
 * @param ctx - Host context carrying the attachment service.
 * @param items - wire attachments (`name`, `mimeType`, and `data` base64 or a `dataUrl`).
 * @returns stored attachment records for the message.
 */
async function saveAttachments(store, ctx, items) {
  if (Array.isArray(items) === false || items.length === 0) return []
  if (items.length > MAX_ATTACHMENTS) throw new Error(`at most ${MAX_ATTACHMENTS} attachments are allowed`)
  const directory = store.attachmentDir()
  await mkdir(directory, { recursive: true })
  const service = safeCall(() => ctx.get('attachments'))
  const saved = []
  for (const item of items) {
    if (isRecord(item) === false) throw new Error('an attachment is malformed')
    const name = sanitizeAttachmentName(item.name)
    const rawData = typeof item.data === 'string' ? item.data : ''
    const incomingUrl = typeof item.dataUrl === 'string' ? item.dataUrl : ''
    const data = attachmentBase64(item)
    if (data === '') throw new Error(`"${name}" is empty (no bytes were sent)`)
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(data) === false) {
      throw new Error(`"${name}" is not valid base64`)
    }
    let bytes
    try {
      bytes = Buffer.from(data, 'base64')
    } catch {
      throw new Error(`"${name}" is not valid base64`)
    }
    if (bytes.length === 0) throw new Error(`"${name}" is empty (0 bytes)`)
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`"${name}" is larger than ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB`)
    }
    const declaredType = firstString(item.mimeType)
      ?? /^data:([^;,]+)/i.exec(incomingUrl)?.[1]
      ?? /^data:([^;,]+)/i.exec(rawData)?.[1]
    const mimeType = typeof declaredType === 'string' && declaredType !== ''
      ? declaredType.slice(0, 120)
      : 'application/octet-stream'
    const id = `att_${randomUUID()}`
    const filePath = join(directory, `${id}-${name}`)
    await writeFile(filePath, bytes)
    const image = isImageMime(mimeType)
    let imageRef
    if (image && service !== undefined && typeof service.saveImage === 'function') {
      // Failure here must not lose the file: the turn continues with the path.
      imageRef = await Promise.resolve()
        .then(() => service.saveImage({ data: new Uint8Array(bytes), mediaType: mimeType, name }))
        .catch(() => undefined)
    }
    saved.push({
      id,
      name,
      mimeType,
      size: bytes.length,
      path: filePath,
      isImage: image,
      ...(image ? { dataUrl: `data:${mimeType};base64,${data}` } : {}),
      ...(imageRef === undefined ? {} : { imageRef }),
    })
  }
  return saved
}

/**
 * Build the model-facing content blocks for one user message with attachments.
 *
 * Text-like files are inlined (bounded, so one large log cannot swallow the
 * window); everything else contributes its metadata and absolute path, which the
 * worker session can open directly.
 * @param text - the user's prompt.
 * @param attachments - stored attachment records.
 * @returns content blocks for the request message.
 */
async function attachmentContent(text, attachments) {
  const blocks = []
  if (typeof text === 'string' && text !== '') blocks.push({ type: 'text', text })
  if (attachments.length === 0) return blocks.length === 0 ? [{ type: 'text', text: '' }] : blocks

  const lines = ['', 'Attached files:']
  let budget = MAX_ATTACHMENT_TEXT_TOTAL
  for (const attachment of attachments) {
    const sizeLabel = formatBytes(attachment.size)
    if (attachment.isImage) {
      lines.push(`- ${attachment.name} (${attachment.mimeType}, ${sizeLabel}) — image attached to this message.`)
      if (attachment.imageRef !== undefined) blocks.push({ type: 'image', attachment: attachment.imageRef })
      continue
    }
    if (isTextAttachment(attachment.name, attachment.mimeType) && budget > 0) {
      let body = ''
      try {
        const raw = await readFile(attachment.path)
        const candidate = raw.subarray(0, MAX_ATTACHMENT_TEXT_CHARS).toString('utf8')
        body = raw.length > MAX_ATTACHMENT_TEXT_CHARS ? `${candidate}\n… truncated` : candidate
      } catch {
        body = ''
      }
      if (body !== '') {
        const allowed = Math.min(budget, MAX_ATTACHMENT_TEXT_CHARS)
        const excerpt = body.length > allowed ? `${body.slice(0, allowed)}\n… truncated` : body
        budget -= Math.min(excerpt.length, allowed)
        lines.push(`- ${attachment.name} (${attachment.mimeType}, ${sizeLabel}) saved at ${attachment.path}`)
        lines.push('```', excerpt, '```')
        continue
      }
    }
    lines.push(`- ${attachment.name} (${attachment.mimeType}, ${sizeLabel}) saved at ${attachment.path} — binary or unreadable, read it from that path if needed.`)
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
  // Keep exactly one leading text block beside the image blocks. A bare
  // image-only prompt still needs this text part for the provider schema.
  const attachmentLines = lines.join('\n')
  const textBlock = blocks.find(block => block.type === 'text')
  if (textBlock === undefined) {
    blocks.unshift({ type: 'text', text: attachmentLines.trimStart() })
  } else {
    textBlock.text = `${textBlock.text}${attachmentLines}`
  }
  return blocks
}

/**
 * Render a byte count for humans.
 * @param bytes - size in bytes.
 * @returns a short label such as `12.3 KB`.
 */
function formatBytes(bytes) {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

/**
 * The instruction trailer that tells the worker where the files are.
 * @param store - thread store owning the attachments directory.
 * @param attachments - stored attachment records.
 * @returns text to append to a dispatched prompt, or an empty string.
 */
function attachmentHandoff(store, attachments) {
  if (Array.isArray(attachments) === false || attachments.length === 0) return ''
  const directory = store.attachmentDir()
  const lines = ['', 'Attached files (open them with your read/search tools):']
  for (const attachment of attachments) {
    if (typeof attachment?.path !== 'string' || attachment.path === '') continue
    // Only paths this plugin wrote are forwarded, never an arbitrary client path.
    if (attachment.path.startsWith(`${directory}/`) === false) continue
    lines.push(`- ${attachment.path} (${attachment.name ?? 'file'}, ${attachment.mimeType ?? 'application/octet-stream'}, ${formatBytes(attachment.size)})`)
  }
  return lines.length > 1 ? lines.join('\n') : ''
}

/* --------------------------------------------------------------- context -- */

/**
 * Read how full one Session's context window is.
 *
 * The token meter folds the Session's projections into `pressureTokens` and the
 * model's `contextWindow`; either may be missing before the first request, which
 * the caller treats as unknown rather than as empty.
 * @param services - lazily read Host services.
 * @param sessionId - Session to inspect.
 * @returns the usage, with `percent` null when the window cannot be measured.
 */
function contextUsage(services, sessionId) {
  const session = safeCall(() => services.sessions?.get(sessionId))
  const meter = services.tokenMeter
  if (session === undefined || session === null || meter === undefined) return null
  const pressure = safeCall(() => meter.contextPressure(session)) ?? {}
  const pressureTokens = typeof pressure.pressureTokens === 'number' && Number.isFinite(pressure.pressureTokens)
    ? pressure.pressureTokens
    : undefined
  const contextWindow = typeof pressure.contextWindow === 'number' && Number.isFinite(pressure.contextWindow) && pressure.contextWindow > 0
    ? pressure.contextWindow
    : undefined
  const percent = pressureTokens === undefined || contextWindow === undefined
    ? null
    : Math.max(0, Math.min(100, Math.round((pressureTokens / contextWindow) * 100)))
  return {
    percent,
    ...(pressureTokens === undefined ? {} : { pressureTokens }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
  }
}

/**
 * The registered Workspace row for a canonical directory.
 * @param services - lazily read Host services.
 * @param workspacePath - canonical workspace directory.
 * @returns the registry entry, or undefined when the directory is unregistered.
 */
function workspaceRecord(services, workspacePath) {
  const list = safeCall(() => services.workspaceRegistry?.list()) ?? []
  if (Array.isArray(list) === false) return undefined
  return list.find(entry => safeRealpath(entry?.path ?? '') === workspacePath)
}

/* ------------------------------------------------------------- prompting -- */

/**
 * Build the system prompt for one turn.
 *
 * Workspace mode states plainly that the Orchestrator can and should inspect
 * the project itself, lists the exact read-only tools it holds, and keeps the
 * hand-off to the worker session for changes the user wants executed.
 * @param input - mode, workspace, worker summary, project context, carry-over summary and tool names.
 * @returns the complete system prompt.
 */
function systemPrompt(input) {
  const { mode, workspace, worker, context, summary, tools, onboarding } = input
  const root = workspace?.path ?? 'an unknown folder'
  const canInspect = tools.length > 0
  const shared = [
    'You are "Orchestrator", a panel inside the DeepSeek Harness right sidebar.',
    "Answer in the user's language. Be concrete and compact: short paragraphs, numbered plans, and explicit next actions instead of preamble.",
    '',
    'HANDOFF PROMPT FORMAT: whenever you draft an implementation prompt, a handoff instruction, or any runnable prompt for the user to copy or send to a worker session, you MUST wrap the ENTIRE prompt in one fenced code block (```text or ```markdown); do not split it into several fences. Put commentary, questions, and explanations outside the fence. Never present a long multi-section worker prompt as loose plain paragraphs.',
    'WRITING STYLE outside fenced Prompt blocks: use clear, direct, everyday language. Avoid em-dashes (—) and en-dashes (–); use commas, periods, or parentheses instead. Keep structure light: short paragraphs, simple bullet points, and at most one level of clean section labels. Do not build walls of ### headings or bold-asterisk clutter.',
  ]
  if (mode === 'workspace') {
    shared.push(
      '',
      'MODE: Workspace.',
      `This thread is the single project-manager thread for the workspace "${workspace?.name ?? basename(root)}" at ${root}.`,
      'One workspace keeps one continuous thread, no matter how many worker sessions it opens, closes, or archives.',
      '',
      canInspect
        ? [
          `You have read-only project inspection tools scoped to that workspace root, and you can and SHOULD use them yourself: ${tools.join(', ')}.`,
          'Whenever the user asks about project status, repository structure, architecture, a bug, code review, recent changes, or "what is in this project", inspect the files and git state directly and answer from what you observed.',
          'Do not ask the user to paste results, and do not answer from the session title alone. Look first, then answer.',
          'Never end a turn on an announcement such as "I will inspect the files", "Let me check", or "First, I\'ll locate the entry points": make the tool calls in the same turn, read the results, then answer. The harness automatically continues a turn that stops on such a preamble.',
          'Your tools are strictly read-only: they can list, read, search, and inspect git history. They cannot write, edit, delete, stage, commit, or run shell commands.',
          'Only draft an instruction for the left worker session when the user wants changes executed, code written, or a mutating command run. Then say what the change is and offer the draft, because "Send to left session" dispatches it there.',
        ].join('\n')
        : 'You have no inspection tools in this profile, so answer from the context below and from the user\'s message. When a request needs files inspected, say so and offer a draft for the worker session.',
    )
    if (worker !== undefined) {
      shared.push(
        '',
        'ACTIVE WORKER SESSION (left sidebar, secondary context; the project directory is primary):',
        `- title: ${worker.title}`,
        `- id: ${worker.id}`,
        ...(worker.cwd === undefined ? [] : [`- directory: ${worker.cwd}`]),
      )
    }
    if (context?.recentSessions?.length > 0) {
      shared.push('', 'RECENT SESSIONS IN THIS WORKSPACE:')
      for (const entry of context.recentSessions) {
        shared.push(`- ${entry.title} (${entry.status})`)
      }
    }
    const tail = context?.activeTail ?? []
    if (tail.length > 0) {
      shared.push('', `TAIL OF THE ACTIVE SESSION (${context.activeTitle}):`)
      for (const line of tail) shared.push(`${line.role === 'user' ? 'USER' : 'WORKER'}: ${line.text}`)
    }
  } else {
    shared.push(
      '',
      'MODE: Idea.',
      'This thread is workspace-independent brainstorming for new projects or cross-project concepts, and it has no project tools and no workspace root.',
      'Help the user shape the idea: clarify the goal, sketch the architecture, list the risks, and end with a short spec they can promote to a workspace thread.',
      'If the user asks about an existing project, tell them to switch to Workspace mode for that project, where you can inspect the files directly.',
    )
  }
  if (onboarding === true) {
    shared.push(
      '',
      'ONBOARDING TURN: this is the project\'s first briefing. Invoke the file-reading tools immediately; do not answer with a preamble that merely promises to look and then stops. Read the manifest, the top-level structure, and the entry points before writing, then answer with the five required sections (Overview, Structure, Entry points, How to run, Next step).',
    )
  }
  if (typeof summary === 'string' && summary.trim() !== '') {
    shared.push('', 'CARRY-OVER SUMMARY of the earlier conversation in this thread:', summary.trim())
  }
  return shared.join('\n')
}

/**
 * Collect the lightweight project context injected on every Workspace turn.
 * @param services - lazily read Host services.
 * @param workspace - the bound workspace.
 * @param sessionId - the session the left sidebar shows.
 * @returns recent sessions with their state and the active session's tail.
 */
function workspaceContext(services, workspace, sessionId) {
  const recentSessions = []
  const titleOf = (session) => firstString(safeCall(() => services.sessionTitle?.get(session)?.title))
  const active = typeof sessionId === 'string' && sessionId !== ''
    ? safeCall(() => services.sessions?.get(sessionId))
    : undefined
  for (const session of safeCall(() => services.sessions?.list()) ?? []) {
    // Session headers may spell the directory through a symlink; the workspace
    // key is canonical, so both sides are compared canonically.
    if (safeRealpath(session?.header?.cwd ?? '') !== workspace.path) continue
    recentSessions.push({
      id: String(session.id),
      title: titleOf(session) ?? 'Untitled session',
      status: session.id === sessionId ? 'active on screen' : 'live',
      at: numberOr(session.header?.createdAt, 0),
    })
  }
  recentSessions.sort((a, b) => b.at - a.at)
  const activeTitle = active === undefined ? 'active session' : titleOf(active) ?? 'Untitled session'
  const activeTail = active === undefined ? [] : sessionTail(active)
  return { recentSessions: recentSessions.slice(0, RECENT_SESSION_LIMIT), activeTitle, activeTail }
}

/**
 * Quote the last few user and assistant lines of one live session.
 *
 * Reads the projection the Session already maintains; a profile without message
 * projections simply contributes no tail.
 * @param session - the live Session.
 * @returns the trailing messages, oldest first.
 */
function sessionTail(session) {
  const projected = safeCall(() => session?.surface?.projectedMessages)
  if (!(projected instanceof Map) || projected.size === 0) return []
  const lines = []
  for (const message of projected.values()) {
    if (message?.role !== 'user' && message?.role !== 'assistant') continue
    const text = (message.content ?? [])
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (text === '') continue
    lines.push({ role: message.role, text: text.length > 220 ? `${text.slice(0, 217)}…` : text })
  }
  return lines.slice(-ACTIVE_TAIL_LIMIT)
}

/**
 * The provider attribution every assistant request message must carry.
 *
 * DSH's output adapters read `message.source.replayState` without first
 * checking that `source` exists, so an assistant message reconstructed from
 * our transcript without this object throws
 * `Cannot read properties of undefined (reading 'replayState')`. Initializing
 * the full source here (with empty-string defaults when a stored message
 * predates attribution) keeps every adapter on its safe foreign-message path.
 * @param message - the stored message, when it has its own attribution.
 * @param thread - the thread's current provider/model.
 * @param selection - the effective provider/model for this turn.
 * @returns a complete `{ kind: 'model', provider, model }` source.
 */
function assistantSource(message, thread, selection) {
  return {
    kind: 'model',
    provider: firstString(message?.provider, thread?.provider, selection?.provider) ?? '',
    model: firstString(message?.model, thread?.model, selection?.model) ?? '',
  }
}

/**
 * Turn the stored transcript into provider messages.
 * @param thread - thread record.
 * @param limit - how many trailing turns to send.
 * @param selection - the effective provider/model for this turn.
 * @returns request messages, oldest first.
 */
function requestMessages(thread, limit, selection) {
  const turns = thread.messages.filter(message => message.role === 'user' || message.role === 'assistant')
  const window = turns.slice(Math.max(0, turns.length - Math.max(2, limit)))
  const messages = []
  for (const message of window) {
    if (typeof message.text !== 'string' || message.text.trim() === '') continue
    if (message.role === 'assistant') {
      messages.push({
        role: 'assistant',
        source: assistantSource(message, thread, selection),
        content: [{ type: 'text', text: message.text }],
      })
      continue
    }
    messages.push({ role: 'user', content: [{ type: 'text', text: message.text }] })
  }
  return messages
}

/* ------------------------------------------------------- project setup -- */

/**
 * Default parent directory for a newly created project workspace.
 * @returns `~/Documents` when it exists, otherwise the home directory.
 */
function defaultProjectsRoot() {
  const documents = join(homedir(), 'Documents')
  return isDirectorySync(documents) ? documents : homedir()
}

/**
 * Whether a path exists and is a directory.
 * @param target - candidate path.
 * @returns whether it is a readable directory.
 */
function isDirectorySync(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * Turn a user- or model-supplied name into one safe directory segment.
 * @param value - proposed project name.
 * @returns a lowercase slug, or an empty string when nothing usable remains.
 */
function normalizeProjectSlug(value) {
  const slug = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 80)
  if (slug === '' || slug === '.' || slug === '..') return ''
  return slug
}

/**
 * Create a project directory, register it as a Workspace, and move an Idea
 * thread into that workspace.
 *
 * Everything outside the new directory is left untouched: the parent must
 * already exist, an existing target must be empty, and the target may not sit
 * inside a registered workspace, so no user repository can be modified.
 * @param ctx - Host context carrying the workspace services.
 * @param store - thread store.
 * @param thread - the Idea thread being promoted.
 * @param body - request payload (`parent`, `name`).
 * @param services - lazily read Host services.
 * @returns the created workspace and the moved thread, or a refusal reason.
 */
async function createProjectWorkspace(ctx, store, thread, body, services) {
  const parentInput = typeof body.parent === 'string' ? body.parent.trim() : ''
  const slug = normalizeProjectSlug(body.name)
  if (parentInput === '') return { ok: false, error: 'choose a parent folder' }
  if (isAbsolute(parentInput) === false) return { ok: false, error: 'the parent folder must be an absolute path' }
  if (slug === '') return { ok: false, error: 'choose a project name' }
  const parent = safeRealpath(parentInput)
  if (isDirectorySync(parent) === false) {
    return { ok: false, error: `the parent folder "${parentInput}" does not exist` }
  }
  const target = join(parent, slug)
  if (target === parent || target === '/') return { ok: false, error: 'refusing to create a workspace at that path' }

  // Never create inside a folder DSH already treats as a workspace: that is a
  // user project, and this operation must not touch it.
  const registered = safeCall(() => services.workspaceRegistry?.list()) ?? []
  for (const workspace of Array.isArray(registered) ? registered : []) {
    const workspacePath = typeof workspace?.path === 'string' ? safeRealpath(workspace.path) : ''
    if (workspacePath === '') continue
    const relation = relative(workspacePath, target)
    const inside = relation === ''
      || (isAbsolute(relation) === false && relation.split(/[\\/]/)[0] !== '..')
    if (inside) {
      return { ok: false, error: `refusing to create a project inside the existing workspace "${workspacePath}"` }
    }
  }

  const existing = await statSafe(target)
  if (existing !== undefined) {
    if (existing.isDirectory() === false) {
      return { ok: false, error: `"${target}" already exists and is not a folder` }
    }
    let entries
    try {
      entries = await readdir(target)
    } catch (error) {
      return { ok: false, error: `cannot inspect "${target}": ${messageOf(error)}` }
    }
    if (entries.length > 0) return { ok: false, error: `"${target}" already exists and is not empty` }
  } else {
    try {
      // Non-recursive on purpose: a missing parent is a mistake, not something
      // to paper over by creating a tree the user did not ask for.
      await mkdir(target)
    } catch (error) {
      return { ok: false, error: `cannot create "${target}": ${messageOf(error)}` }
    }
  }

  let workspace
  try {
    const controller = ctx.get('workspaceController')
    if (controller !== undefined) {
      const created = await controller.create({ path: target })
      workspace = created?.workspace
    }
    if (workspace === undefined) {
      const registry = ctx.get('workspaceRegistry')
      if (registry === undefined) throw new Error('the workspace registry is not mounted')
      workspace = await registry.create(target)
    }
  } catch (error) {
    return { ok: false, error: `the folder was created but DSH could not register it: ${messageOf(error)}` }
  }
  const workspacePath = typeof workspace?.path === 'string' ? workspace.path : target
  const workspaceTitle = typeof workspace?.title === 'string' && workspace.title !== '' ? workspace.title : slug
  const workspaceId = workspace?.workspaceId ?? workspace?.id

  // Move the brainstorming history into this workspace's single thread.
  const sibling = store.all().find(candidate =>
    candidate.id !== thread.id && candidate.mode === 'workspace' && candidate.workspacePath === workspacePath)
  let moved
  if (sibling === undefined) {
    thread.mode = 'workspace'
    thread.workspacePath = workspacePath
    thread.workspaceName = workspaceTitle
    thread.title = workspaceTitle
    thread.updatedAt = Date.now()
    moved = thread
  } else {
    sibling.messages.push(...thread.messages)
    sibling.updatedAt = Date.now()
    if (sibling.summary === '') sibling.summary = thread.summary
    store.remove(thread.id)
    moved = sibling
  }
  await store.save()
  return {
    ok: true,
    workspace: { id: workspaceId, path: workspacePath, title: workspaceTitle },
    thread: moved,
  }
}

/* ---------------------------------------------------------- inspection -- */

/**
 * Read-only project inspection.
 *
 * These handlers are native to the plugin on purpose. Running the shipped
 * `read`/`glob`/`grep` tools through `ctx.tools.execute()` without an Agent
 * assumes a model-step context the headless loop cannot supply, and the live
 * host rejected it with `Cannot read properties of undefined (reading
 * 'replayState')`. The native handlers below keep the same contract — the same
 * workspace scoping, and the same read envelope the model already knows from
 * its worker sessions — without borrowing an execution path that requires a
 * running step.
 *
 * Every path passes {@link resolveInWorkspace}: resolved against the workspace
 * root, canonicalized through `realpathSync`, and refused when it leaves the
 * root. Directories are walked without following symlinks, so a link cannot
 * widen the fence either. Nothing here writes.
 */

/** Directories skipped by glob and grep unless the request names them. */
const IGNORED_DIRECTORIES = new Set(['.git', 'node_modules', 'target', 'dist', 'build'])
/** Largest file `read` will open. */
const READ_MAX_FILE_BYTES = 2_000_000
/** Lines one `read` call returns by default and at most. */
const READ_DEFAULT_LINES = 2_000
const READ_MAX_LINES = 5_000
/** Characters kept per line before a truncation marker. */
const READ_MAX_LINE_CHARS = 2_000
/** Paths one `glob` call returns. */
const GLOB_MAX_RESULTS = 400
/** Matches one `grep` call returns. */
const GREP_MAX_MATCHES = 200
/** Largest file `grep` will scan. */
const GREP_MAX_FILE_BYTES = 512_000
/** Lines scanned per file before moving on. */
const GREP_MAX_LINES_PER_FILE = 4_000
/** Characters kept per matching line. */
const GREP_MAX_LINE_CHARS = 300
/** Filesystem entries one walk may visit. */
const SCAN_MAX_ENTRIES = 40_000
/** Directory depth one walk may reach. */
const SCAN_MAX_DEPTH = 14

/** Model-facing schemas of the read-only inspection toolset. */
const INSPECTION_TOOL_SCHEMAS = [
  {
    name: 'read',
    description: 'Read a UTF-8 text file from the project and return line-numbered content. '
      + 'Paths are relative to the workspace root; binary files and anything outside the root are refused. '
      + 'Use offset and limit to page through a large file.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['file_path'],
      properties: {
        file_path: { type: 'string', description: 'Path to read, relative to the workspace root.' },
        offset: { type: 'integer', minimum: 1, description: '1-based first line to return. Defaults to 1.' },
        limit: { type: 'integer', minimum: 1, description: 'Maximum number of lines to return. Defaults to 2000.' },
      },
    },
  },
  {
    name: 'glob',
    description: 'Find files, not directories, whose paths match a glob pattern (*, ?, **, {a,b}). '
      + 'Returns workspace-relative paths. `.git`, `node_modules`, `target`, `dist`, and `build` are skipped '
      + 'unless the pattern names them.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['pattern'],
      properties: {
        pattern: { type: 'string', description: 'Glob pattern such as "**/*.ts" or "src/**/*.test.js". A pattern with no "/" matches the basename at any depth.' },
        path: { type: 'string', description: 'Directory to search in, relative to the workspace root. Defaults to the root.' },
      },
    },
  },
  {
    name: 'grep',
    description: 'Search UTF-8 file contents with a JavaScript regular expression and return '
      + '`path:line: content` matches. `.git`, `node_modules`, `target`, `dist`, and `build` are skipped '
      + 'unless the search path names them.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['pattern'],
      properties: {
        pattern: { type: 'string', description: 'Regular expression to search for.' },
        path: { type: 'string', description: 'File or directory to search, relative to the workspace root. Defaults to the root.' },
        include: { type: 'string', description: 'One glob filter for which files to search, such as "*.ts". Negation is not supported.' },
      },
    },
  },
]

/** The native read-only git inspection tool. */
const GIT_TOOL = {
  name: 'git',
  description: 'Inspect the project git state read-only: status, diff, log, show, rev-parse, or ls-files. '
    + 'It cannot stage, commit, checkout, push, or otherwise modify the repository.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['command'],
    properties: {
      command: {
        type: 'string',
        enum: GIT_COMMANDS,
        description: 'Read-only git subcommand to run.',
      },
      args: {
        type: 'array',
        items: { type: 'string' },
        description: 'Additional arguments, such as ["--stat"], ["--oneline", "-n", "20"], ["HEAD~3..HEAD"], or a path. '
          + 'Any flag outside the read-only allowlist is refused.',
      },
    },
  },
}

/**
 * Flags each read-only git subcommand accepts.
 *
 * Anything starting with `-` and missing here is refused before the process
 * starts, so a model cannot reach a writing or network form of the command
 * (`--output`, `-c`, `--upload-pack`, …). A bare `--` path separator is allowed.
 */
const GIT_FLAGS = {
  status: new Set(['--short', '-s', '--porcelain', '--branch', '-b', '--untracked-files=no', '--untracked-files=all', '--no-renames']),
  diff: new Set(['--stat', '--numstat', '--shortstat', '--name-only', '--name-status', '--cached', '--staged', '--no-color', '--color=never', '--no-renames', '--find-renames', '-U0', '-U1', '-U2', '-U3', '-U5', '-U10', '--']),
  log: new Set(['--oneline', '--stat', '--numstat', '--shortstat', '--graph', '--decorate', '--no-decorate', '--name-only', '--name-status', '--reverse', '--all', '--no-color', '--color=never', '--no-merges', '--first-parent', '-n', '--', '-5', '-10', '-20', '-50']),
  show: new Set(['--stat', '--numstat', '--shortstat', '--name-only', '--name-status', '--no-color', '--color=never', '--no-patch', '-s', '--']),
  'rev-parse': new Set(['--abbrev-ref', '--show-toplevel', '--is-inside-work-tree', '--short', '--verify', '--']),
  'ls-files': new Set(['--cached', '--modified', '--deleted', '--others', '--exclude-standard', '--stage', '--']),
}

/** Compiled segment matchers, keyed by pattern segment. */
let MATCHER_CACHE

/**
 * Run one orchestrator turn: stream the answer, execute read-only inspection
 * calls the model asks for, and continue until it answers or the round budget
 * ends.
 *
 * Only this plugin's inspection toolset is ever presented or executed. Tool
 * traffic stays inside the turn: the durable transcript keeps the user message
 * and the final assistant text only, so a later turn never replays a dangling
 * tool call.
 * @param input - llm, thread, selection, workspace, services, config, emit and signal.
 * @returns the combined answer text and any terminal failure.
 */
async function runOrchestratorTurn(input) {
  const { llm, thread, selection, workspace, worker, services, sessionId, config, emit, signal } = input
  const currentAttachments = Array.isArray(input.attachments) ? input.attachments : []
  const root = workspace?.path
  // Workspace mode owns the project tools; Idea mode advertises none at all, so a
  // model can never try to call one there.
  const toolsEnabled = thread.mode === 'workspace' && root !== undefined
  // Onboarding is only meaningful when the inspection tools exist; without them
  // the briefing has to come from the surrounding context.
  const onboarding = input.onboarding === true && toolsEnabled
  const inspection = toolsEnabled ? buildInspection(root) : { specs: [], names: new Set(), root: undefined }
  const context = workspace === undefined ? undefined : workspaceContext(services, workspace, sessionId)
  const toolNames = inspection.specs.map(spec => spec.name)
  const system = systemPrompt({
    mode: thread.mode,
    workspace,
    worker,
    context,
    summary: thread.summary,
    tools: toolNames,
    onboarding,
  })
  const working = requestMessages(thread, config.historyLimit, selection)
  if (onboarding) {
    // The stored user line stays short so the transcript reads cleanly; the
    // procedure itself is injected for this turn only.
    working.push({ role: 'user', content: [{ type: 'text', text: onboardingInstruction(workspace, toolNames) }] })
  }
  if (currentAttachments.length > 0) {
    // Only the message being sent carries its files; history keeps plain text so
    // a screenshot is not re-billed on every later turn.
    const last = working[working.length - 1]
    if (last?.role === 'user') {
      last.content = await attachmentContent(
        last.content.map(block => block.text ?? '').join(''),
        currentAttachments,
      )
    }
  }
  const maxTokens = outputTokenBudget(config)
  let text = ''
  // Text from the latest round that produced no tool call. It is the answer the
  // model actually delivered, without earlier tool-round narration.
  let finalText = ''
  // Text assembled across output-token stops. It is stitched without a paragraph
  // separator because the model was cut mid-sentence.
  let lengthText = ''
  let lengthContinuations = 0
  // The round after an output-token stop must continue the exact word, not start
  // a new paragraph.
  let seamlessNextRound = false
  let failure
  let toolCalls = 0
  let continuations = 0
  let round = 0
  // A stalled continuation spends one extra model round, so the budget grows in
  // step instead of being consumed by the preamble.
  let roundsBudget = MAX_TOOL_ROUNDS
  // Text emitted before automatic continuations, used only when a continuation
  // never produced a final round.
  let stripPrefixLength = 0

  while (round < roundsBudget) {
    round += 1
    const seamless = seamlessNextRound
    seamlessNextRound = false
    let roundText = ''
    const calls = []
    let finish
    let roundFailure
    const request = {
      provider: selection.provider,
      model: selection.model,
      // Empty means omit the field so the provider or adapter default applies.
      ...(typeof selection.effort === 'string' && selection.effort !== ''
        ? { reasoningEffort: selection.effort }
        : {}),
      // Some provider routes require a stable session identity for routing and
      // prompt-cache reuse; an orchestrator thread is not a DSH Session, so it
      // carries its own.
      sessionId: thread.routingSessionId,
      system,
      messages: working,
      maxTokens,
      signal,
      ...(toolsEnabled ? { tools: inspection.specs } : {}),
    }
    for await (const chunk of llm.stream(request)) {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
        // A new round starts a new paragraph. Without this separator, a round
        // that ends on '.' and a next round that starts on a path glue together
        // as "instructions).PROJECT_STATE.md".
        if (seamless === false
          && roundText === ''
          && text !== ''
          && /\s$/.test(text) === false
          && /^\s/.test(chunk.text) === false) {
          text += '\n\n'
          emit({ type: 'delta', text: '\n\n' })
        }
        roundText += chunk.text
        text += chunk.text
        emit({ type: 'delta', text: chunk.text })
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
        calls.push(chunk.block)
      } else if (chunk.type === 'finish') {
        finish = chunk.reason ?? {}
        if (finish.kind === 'error' || finish.kind === 'aborted') {
          roundFailure = failureOf(finish.failure, finish.kind === 'aborted')
        }
      }
    }
    if (roundFailure !== undefined) {
      failure = roundFailure
      break
    }
    if (isOutputLimitFinish(finish) && calls.length === 0 && lengthContinuations < MAX_LENGTH_CONTINUATIONS) {
      // The output budget ran out mid-sentence. Keep the fragment, ask for a
      // seamless continuation, and let the next round append directly to it.
      lengthContinuations += 1
      roundsBudget += 1
      lengthText = stitchText(lengthText, roundText)
      seamlessNextRound = true
      if (roundText.trim() !== '') {
        working.push({
          role: 'assistant',
          source: assistantSource(undefined, thread, selection),
          content: [{ type: 'text', text: roundText }],
        })
      }
      working.push({ role: 'user', content: [{ type: 'text', text: LENGTH_CONTINUATION_NUDGE }] })
      continue
    }
    if (calls.length === 0) {
      // Remember the latest no-tool delivery; a continuation overwrites it when
      // the next round finishes, and the final answer never includes narration
      // emitted alongside tool calls.
      finalText = roundText
    }
    if (calls.length === 0 || toolsEnabled === false) {
      // Every tool-capable turn, typed or button-initiated, gets the same guard:
      // a stop with no tool call and only a preamble is continued instead of
      // being shown as the final answer.
      if (toolsEnabled
        && continuations < MAX_TURN_CONTINUATIONS
        && needsTurnContinuation({ text, roundText, onboarding })) {
        continuations += 1
        roundsBudget += 1
        // Drop every preamble produced so far once a continuation lands.
        stripPrefixLength = text.length
        if (roundText.trim() !== '') {
          working.push({
            role: 'assistant',
            source: assistantSource(undefined, thread, selection),
            content: [{ type: 'text', text: roundText }],
          })
        }
        working.push({ role: 'user', content: [{ type: 'text', text: continuationNudge(toolNames, onboarding) }] })
        // The Client keeps its spinner running on this frame; the user sees the
        // turn as still working instead of a one-line answer that did nothing.
        emit({
          type: 'retry',
          reason: onboarding ? 'onboarding-preamble' : 'preamble',
          attempt: continuations,
        })
        continue
      }
      break
    }

    working.push({
      role: 'assistant',
      source: assistantSource(undefined, thread, selection),
      content: [
        ...(roundText.trim() === '' ? [] : [{ type: 'text', text: roundText }]),
        ...calls,
      ],
    })

    for (const call of calls) {
      let outcome
      if (inspection.names.has(call.name) === false) {
        outcome = { isError: true, text: `tool "${call.name}" is not available. Use ${[...inspection.names].join(', ')}.` }
      } else if (toolCalls >= MAX_TOOL_CALLS) {
        outcome = { isError: true, text: 'inspection budget for this turn is used up; answer from what you already observed.' }
      } else {
        toolCalls += 1
        outcome = await invokeInspection({ root, call, signal })
      }
      emit({
        type: 'tool',
        name: call.name,
        label: outcome.label ?? call.name,
        ok: outcome.isError !== true,
      })
      working.push({
        role: 'tool',
        source: { kind: 'tool', callId: call.id },
        toolCallId: call.id,
        content: [{ type: 'text', text: truncateText(outcome.text, MAX_TOOL_RESULT_CHARS) }],
        isError: outcome.isError === true,
      })
    }
  }

  // Prefer the last no-tool round: it is the delivered answer, and it naturally
  // drops tool-round narration. Stitch it onto any output-token fragments so a
  // continued answer reads as one message. Fall back to the accumulated stream
  // when the model never delivered an answer (round cap or retries exhausted).
  let answer
  if (finalText.trim() !== '' && looksLikePreamble(finalText) === false) {
    answer = stitchText(lengthText, finalText)
  } else if (lengthText.trim() !== '') {
    answer = lengthText
  } else {
    answer = text
    if (stripPrefixLength > 0) {
      const candidate = text.slice(stripPrefixLength).trimStart()
      if (candidate.trim() !== '' && looksLikePreamble(candidate) === false) answer = candidate
    }
  }
  return { text: answer, failure, toolCalls, continuations }
}

/**
 * The procedure injected into one onboarding turn.
 * @param workspace - the bound workspace.
 * @param tools - model-facing inspection tool names.
 * @returns the instruction text added after the short stored user line.
 */
function onboardingInstruction(workspace, tools) {
  const root = workspace?.path ?? 'the workspace'
  const name = workspace?.name ?? basename(root)
  return [
    `Onboarding briefing for the workspace "${name}" at ${root}.`,
    'This is the first turn of this workspace thread, so it must produce a grounded briefing instead of a question or a promise.',
    '',
    'PROCEDURE: inspect first, then write:',
    tools.length > 0
      ? `You have these read-only, file-reading inspection tools: ${tools.join(', ')}.`
      : 'No inspection tools are mounted, so say that plainly rather than pretending to inspect.',
    '1. Your first response MUST contain tool calls. Invoke the file-reading tools immediately: start with glob (or git status) for the top level, then read the manifest and the entry points you found.',
    '2. Never answer with a preamble such as "Sure, let me take a look", "I will inspect the project", or "Give me a moment" and then stop. A reply that promises inspection without a tool call is a failed onboarding turn, and the harness automatically continues without waiting for the user.',
    '3. Inspect before writing: list the top-level structure, open the primary entry point(s), read the package/project manifest, and check git status and recent commits when git is available.',
    '4. End with exactly these five sections, each with a heading:',
    '   ## Overview: what the project is and does, in two or three sentences.',
    '   ## Structure: the directories and files that matter.',
    '   ## Entry points: the files to open first and what each one starts.',
    '   ## How to run: install, run, test, and verify commands justified by the files.',
    '   ## Next step: the single most useful thing to do next.',
    '5. Ground every claim in what you read; write "not found" instead of guessing, and keep the briefing compact.',
  ].join('\n')
}

/**
 * The silent nudge appended when a turn stalls on an announcement.
 * @param tools - model-facing inspection tool names.
 * @param onboarding - whether this is the opening briefing turn.
 * @returns the continuation instruction.
 */
function continuationNudge(tools, onboarding) {
  return [
    'Proceed immediately—call the read/search tools now to inspect those sections and complete the full response.',
    'Do not announce, restate, or describe what you are about to do; make the tool calls in this turn.',
    tools.length > 0
      ? `Available tools: ${tools.join(', ')}; start with glob or git status, then read the files you found.`
      : '',
    onboarding
      ? 'Finish with all five headings: ## Overview, ## Structure, ## Entry points, ## How to run, ## Next step.'
      : 'Then answer the original request in full, grounded in what you read.',
  ].filter(line => line !== '').join('\n')
}

/**
 * Whether a turn stopped before doing the work.
 *
 * The decision is structural, not phrase-based. A round that produced no tool
 * call is continued when its latest reply is an announcement: no substantive
 * markdown/code/list output, and future or progressive framing around an
 * inspection action. This applies after any prior tool rounds, not only the
 * first round, so a mid-turn "Let me page through..." is continued. A
 * one-sentence reply is checked at either end; a multi-sentence reply only when
 * it still ends on the announcement.
 * Onboarding additionally requires its five briefing sections. A real short
 * answer such as "Yes, that looks right." has no intent framing and passes.
 * @param input - accumulated text, latest round text and turn mode.
 * @returns whether to continue the turn automatically.
 */
function needsTurnContinuation(input) {
  const { text, roundText, onboarding } = input
  const latest = String(roundText ?? '').trim()
  const all = String(text ?? '').trim()
  if (all === '') return true
  if (onboarding) {
    const answered = onboardingSectionsAnswered(all)
    if (answered >= ONBOARDING_SECTIONS.length) return false
    return looksLikePreamble(latest)
      || all.length <= TURN_PREAMBLE_MAX_CHARS
      || answered < Math.ceil(ONBOARDING_SECTIONS.length / 2)
  }
  return looksLikePreamble(latest)
}

/**
 * Whether a reply reads as an announcement of future work.
 *
 * Substantive output (headings, fenced code, lists, tables, blockquotes) is
 * always treated as an answer. Otherwise the reply is a preamble when its first
 * or last sentence uses future/progressive framing around an inspection action.
 * @param text - one round's reply.
 * @returns whether it is a stalled preamble.
 */
function looksLikePreamble(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return true
  if (hasSubstantiveOutput(trimmed)) return false
  const sentences = splitSentences(trimmed)
  const starts = sentenceAnnouncesWork(sentences[0] ?? '')
  const ends = sentenceAnnouncesWork(sentences[sentences.length - 1] ?? '')
  // A one-sentence reply may announce work at either end. A multi-sentence reply
  // is only stalled when it still ends on the announcement; a substantive
  // second sentence means the model did answer.
  if (sentences.length === 1) return starts || ends
  return ends
}

/**
 * Split a reply into sentences and non-empty lines.
 * @param text - candidate reply.
 * @returns trimmed sentences, oldest first.
 */
function splitSentences(text) {
  return String(text ?? '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map(part => part.trim())
    .filter(part => part !== '')
}

/**
 * Whether a reply already contains answer-shaped output.
 * @param text - candidate reply.
 * @returns whether it carries a heading, fenced code, list, table or quote.
 */
function hasSubstantiveOutput(text) {
  return /(^|\n)\s{0,3}#{1,6}\s+\S/.test(text)
    || /```/.test(text)
    || /(^|\n)\s*(?:[-*+]|\d+[.)])\s+\S/.test(text)
    || /(^|\n)\s*\|.+\|\s*(?:\n|$)/.test(text)
    || /(^|\n)\s*>\s+\S/.test(text)
}

/**
 * Whether one sentence announces future inspection work.
 * @param sentence - one sentence or line.
 * @returns whether it frames an inspection action as pending.
 */
function sentenceAnnouncesWork(sentence) {
  const tokens = tokenizeSentence(sentence)
  if (tokens.length === 0) return false
  // "Starting onboarding…", "Locating the documents…", "Checking the tree…"
  if (isGerundAction(tokens[0])) return true
  for (let index = 0; index < tokens.length; index += 1) {
    // "I'll locate…", "First, I'll inspect…", "Let me check…", "I will take a look…"
    if (hasIntentMarker(tokens, index) && hasActionWithin(tokens, index + 1, 6)) return true
    // "I'm locating…", "I am checking…", "We are reading…"
    const progressiveI = tokens[index] === 'i' && tokens[index + 1] === 'am'
    const progressiveWe = tokens[index] === 'we' && tokens[index + 1] === 'are'
    const contracted = tokens[index] === "i'm" || tokens[index] === "we're"
    const actionIndex = progressiveI || progressiveWe ? index + 2 : index + 1
    if ((progressiveI || progressiveWe || contracted) && isGerundAction(tokens[actionIndex] ?? '')) return true
  }
  return false
}

/**
 * Lower-case a sentence into word tokens, normalizing curly apostrophes.
 * @param sentence - one sentence or line.
 * @returns word tokens.
 */
function tokenizeSentence(sentence) {
  return String(sentence ?? '').toLowerCase().replace(/[’]/g, "'").match(/[a-z']+/g) ?? []
}

/**
 * Whether a token starts an explicit future or permission marker.
 * @param tokens - sentence tokens.
 * @param index - token position.
 * @returns whether the token announces future work.
 */
function hasIntentMarker(tokens, index) {
  const token = tokens[index]
  if (token === "i'll" || token === "i'm" || token === "we'll" || token === "we're" || token === "let's") return true
  if (token === 'let' && (tokens[index + 1] === 'me' || tokens[index + 1] === 'us')) return true
  if (token === 'will' || token === 'shall') {
    return index === 0 || tokens[index - 1] === 'i' || tokens[index - 1] === 'we'
  }
  if ((token === 'going' || token === 'about') && tokens[index + 1] === 'to') return true
  return false
}

/**
 * Whether an inspection action appears within a short token window.
 * @param tokens - sentence tokens.
 * @param start - first token to inspect.
 * @param span - how many tokens to scan.
 * @returns whether a base or gerund action is present.
 */
function hasActionWithin(tokens, start, span) {
  for (let index = start; index < Math.min(tokens.length, start + span); index += 1) {
    if (INSPECTION_ACTIONS.has(tokens[index]) || isGerundAction(tokens[index])) return true
  }
  return false
}

/**
 * Whether a word is the progressive form of an inspection action.
 * @param word - candidate token.
 * @returns whether it is an action gerund.
 */
function isGerundAction(word) {
  if (typeof word !== 'string' || word.endsWith('ing') === false) return false
  const stem = word.slice(0, -3)
  return INSPECTION_ACTIONS.has(stem)
    || INSPECTION_ACTIONS.has(`${stem}e`)
    || INSPECTION_ACTIONS.has(stem.slice(0, -1))
}

/**
 * Count the required onboarding headings present in a reply.
 * @param text - candidate answer.
 * @returns how many of `ONBOARDING_SECTIONS` appear as headings.
 */
function onboardingSectionsAnswered(text) {
  // A continuation is concatenated onto the preamble, so a heading can arrive
  // without a preceding newline; treating `#` runs as boundaries keeps the
  // check correct for both separately streamed and concatenated text.
  const normalized = String(text ?? '').toLowerCase().replace(/#{1,6}\s*/g, '\n')
  let answered = 0
  for (const section of ONBOARDING_SECTIONS) {
    const pattern = new RegExp(`(^|\\n)\\s*(?:\\*\\*)?${section}\\b`, 'i')
    if (pattern.test(normalized)) answered += 1
  }
  return answered
}

/**
 * Present the native read-only inspection tools.
 * @param root - the workspace root every tool is scoped to.
 * @returns model-facing schemas and the callable name set.
 */
function buildInspection(root) {
  const specs = [...INSPECTION_TOOL_SCHEMAS, GIT_TOOL]
  return { specs, names: new Set(specs.map(spec => spec.name)), root }
}

/**
 * Execute one model-requested inspection call.
 * @param input - workspace root, the call, and cancellation.
 * @returns rendered model-facing text and its failure state.
 */
async function invokeInspection(input) {
  const { root, call, signal } = input
  const args = parseToolArguments(call.arguments)
  try {
    if (signal?.aborted) return { isError: true, text: 'inspection cancelled', label: call.name }
    switch (call.name) {
      case 'read': return await readInspection(root, args)
      case 'glob': return await globInspection(root, args, signal)
      case 'grep': return await grepInspection(root, args, signal)
      case 'git': return await runGitInspection(root, call.arguments, signal)
      default: return { isError: true, text: `unknown tool "${call.name}"`, label: call.name }
    }
  } catch (error) {
    return { isError: true, text: messageOf(error), label: call.name }
  }
}

/**
 * Read one UTF-8 file with the line-numbered envelope the shipped read tool uses.
 * @param root - workspace root.
 * @param args - `file_path`, optional `offset` and `limit`.
 * @returns the rendered file window.
 */
async function readInspection(root, args) {
  const requested = typeof args.file_path === 'string' ? args.file_path.trim() : ''
  if (requested === '') return { isError: true, text: 'read needs a file_path', label: 'read' }
  const absolute = resolveInWorkspace(root, requested)
  const relativePath = workspaceRelative(root, absolute)
  const label = `read ${relativePath}`
  const info = await statSafe(absolute)
  if (info === undefined) return { isError: true, text: `cannot read "${relativePath}": not found`, label }
  if (info.isFile() === false) return { isError: true, text: `cannot read "${relativePath}": not a regular file`, label }
  if (info.size > READ_MAX_FILE_BYTES) {
    return {
      isError: true,
      text: `"${relativePath}" is ${info.size} bytes, over the ${READ_MAX_FILE_BYTES}-byte read limit; search it with grep instead`,
      label,
    }
  }
  const buffer = await readFile(absolute)
  if (looksBinary(buffer)) return { isError: true, text: `cannot read "${relativePath}": binary file`, label }
  const lines = buffer.toString('utf8').split(/\r?\n/)
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  const total = lines.length
  const offset = clampInteger(args.offset, 1, Math.max(1, total), 1)
  const limit = clampInteger(args.limit, 1, READ_MAX_LINES, READ_DEFAULT_LINES)
  const end = Math.min(total, offset + limit - 1)
  const body = lines
    .slice(offset - 1, end)
    .map((line, index) => `${offset + index}: ${truncateLine(line, READ_MAX_LINE_CHARS)}`)
    .join('\n')
  const footer = end < total
    ? `(Showing lines ${offset}-${end} of ${total}. Use offset=${end + 1} to continue.)`
    : `(End of file - total ${total} lines)`
  return {
    isError: false,
    label,
    text: `<path>${relativePath}</path>\n<type>file</type>\n<content>\n${body === '' ? footer : `${body}\n\n${footer}`}\n</content>`,
  }
}

/**
 * List workspace files matching a glob pattern.
 * @param root - workspace root.
 * @param args - `pattern` and optional `path`.
 * @param signal - cancellation.
 * @returns workspace-relative paths.
 */
async function globInspection(root, args, signal) {
  const rawPattern = typeof args.pattern === 'string' ? args.pattern.trim().replace(/\\/g, '/') : ''
  if (rawPattern === '') return { isError: true, text: 'glob needs a pattern', label: 'glob' }
  if (rawPattern.length > 300) return { isError: true, text: 'glob pattern is too long', label: 'glob' }
  if (isAbsolute(rawPattern) || rawPattern.split('/').includes('..')) {
    return { isError: true, text: 'glob patterns are relative to the workspace root', label: 'glob' }
  }
  const hasSlash = rawPattern.includes('/')
  const patterns = expandBraces(rawPattern).map(part => part.split('/'))
  // Brace alternatives can name an ignored directory too ({src,dist}/**), so the
  // allow-list is computed after expansion.
  const allowIgnored = new Set(
    expandBraces(rawPattern)
      .flatMap(alternative => alternative.split('/'))
      .filter(segment => IGNORED_DIRECTORIES.has(segment)),
  )
  const base = typeof args.path === 'string' && args.path.trim() !== ''
    ? resolveInWorkspace(root, args.path.trim())
    : safeRealpath(root)
  const matches = (relativePath) => {
    const segments = relativePath.split('/')
    if (hasSlash) return patterns.some(parts => matchSegments(parts, segments))
    const baseName = segments[segments.length - 1] ?? ''
    return patterns.some(parts => parts.length === 1 && matchSegment(parts[0], baseName))
  }
  const found = []
  const scan = await walkProjectFiles(root, base, {
    allowIgnored,
    signal,
    onFile(relativePath) {
      if (matches(relativePath) === false) return true
      found.push(relativePath)
      return found.length < GLOB_MAX_RESULTS
    },
  })
  const label = `glob ${rawPattern}`
  if (found.length === 0) {
    return { isError: false, label, text: `No files matched "${rawPattern}" under the workspace root.` }
  }
  const footer = scan.truncated || found.length >= GLOB_MAX_RESULTS
    ? `(Showing the first ${found.length} paths; narrow the pattern to see more.)`
    : `(${found.length} ${found.length === 1 ? 'path' : 'paths'})`
  return { isError: false, label, text: `${found.join('\n')}\n\n${footer}` }
}

/**
 * Search workspace file contents with a regular expression.
 * @param root - workspace root.
 * @param args - `pattern`, optional `path` and `include`.
 * @param signal - cancellation.
 * @returns `path:line: content` matches.
 */
async function grepInspection(root, args, signal) {
  const rawPattern = typeof args.pattern === 'string' ? args.pattern : ''
  if (rawPattern === '') return { isError: true, text: 'grep needs a pattern', label: 'grep' }
  if (rawPattern.length > 500) return { isError: true, text: 'grep pattern is too long', label: 'grep' }
  let regex
  try {
    regex = new RegExp(rawPattern)
  } catch (error) {
    return { isError: true, text: `invalid regular expression: ${messageOf(error)}`, label: 'grep' }
  }
  const includePattern = typeof args.include === 'string' && args.include.trim() !== ''
    ? args.include.trim().replace(/\\/g, '/')
    : undefined
  const includeMatcher = includePattern === undefined ? undefined : includeFilter(includePattern)
  const base = typeof args.path === 'string' && args.path.trim() !== ''
    ? resolveInWorkspace(root, args.path.trim())
    : safeRealpath(root)
  const rootReal = safeRealpath(root)
  const allowIgnored = new Set(
    (base === rootReal ? '' : workspaceRelative(root, base))
      .split('/')
      .filter(segment => IGNORED_DIRECTORIES.has(segment)),
  )
  const matches = []
  let scannedFiles = 0
  let skippedFiles = 0
  const scan = await walkProjectFiles(root, base, {
    allowIgnored,
    signal,
    async onFile(relativePath, absolute) {
      if (includeMatcher !== undefined && includeMatcher(relativePath) === false) return true
      const info = await statSafe(absolute)
      if (info === undefined || info.isFile() === false) return true
      if (info.size > GREP_MAX_FILE_BYTES) {
        skippedFiles += 1
        return true
      }
      let buffer
      try {
        buffer = await readFile(absolute)
      } catch {
        return true
      }
      if (looksBinary(buffer)) {
        skippedFiles += 1
        return true
      }
      scannedFiles += 1
      const lines = buffer.toString('utf8').split(/\r?\n/)
      for (let index = 0; index < lines.length && index < GREP_MAX_LINES_PER_FILE; index += 1) {
        if (regex.test(lines[index]) === false) continue
        matches.push(`${relativePath}:${index + 1}: ${truncateLine(lines[index], GREP_MAX_LINE_CHARS)}`)
        if (matches.length >= GREP_MAX_MATCHES) return false
      }
      return true
    },
  })
  const label = `grep ${rawPattern}`
  if (matches.length === 0) {
    return {
      isError: false,
      label,
      text: `No matches for "${rawPattern}" in ${scannedFiles} searched ${scannedFiles === 1 ? 'file' : 'files'}.`,
    }
  }
  const notes = []
  if (scan.truncated) notes.push('search stopped early')
  if (skippedFiles > 0) notes.push(`${skippedFiles} binary or oversized ${skippedFiles === 1 ? 'file' : 'files'} skipped`)
  const suffix = notes.length === 0 ? '' : `; ${notes.join('; ')}`
  const footer = `(${matches.length}${matches.length >= GREP_MAX_MATCHES ? '+' : ''} ${matches.length === 1 ? 'match' : 'matches'}${suffix})`
  return { isError: false, label, text: `${matches.join('\n')}\n\n${footer}` }
}

/**
 * Walk workspace files without following symlinks.
 *
 * Symlinked entries are skipped outright, so a link inside the workspace cannot
 * lead the walk outside it or into a cycle.
 * @param root - workspace root that reported paths are relative to.
 * @param base - file or directory to start from, already resolved and contained.
 * @param options - ignore policy, cancellation, and the per-file visitor.
 * @returns whether the walk was cut short and how many entries it visited.
 */
async function walkProjectFiles(root, base, options) {
  const rootReal = safeRealpath(root)
  const baseReal = safeRealpath(base)
  const baseInfo = await statSafe(baseReal)
  if (baseInfo === undefined) throw new Error(`cannot read "${workspaceRelative(root, baseReal)}": not found`)
  if (baseInfo.isFile()) {
    const keepGoing = await options.onFile(workspaceRelative(root, baseReal), baseReal)
    return { truncated: keepGoing === false, visited: 1 }
  }
  if (baseInfo.isDirectory() === false) throw new Error('the inspection path is neither a file nor a directory')
  const stack = [{ directory: baseReal, depth: 0 }]
  let visited = 0
  while (stack.length > 0) {
    if (options.signal?.aborted) throw new Error('inspection cancelled')
    const { directory, depth } = stack.pop()
    if (depth > SCAN_MAX_DEPTH) continue
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      visited += 1
      if (visited > SCAN_MAX_ENTRIES) return { truncated: true, visited }
      const absolute = join(directory, entry.name)
      const relativePath = workspaceRelative(rootReal, absolute)
      if (relativePath.startsWith('..')) continue
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name) && options.allowIgnored?.has(entry.name) !== true) continue
        stack.push({ directory: absolute, depth: depth + 1 })
        continue
      }
      // `isFile()` is false for symlinks and special files; both are skipped.
      if (entry.isFile() === false) continue
      const keepGoing = await options.onFile(relativePath, absolute)
      if (keepGoing === false) return { truncated: true, visited }
    }
  }
  return { truncated: false, visited }
}

/**
 * Expand `{a,b}` alternatives, bounded so a pattern cannot fan out without limit.
 * @param pattern - pattern fragment.
 * @returns every alternative.
 */
function expandBraces(pattern) {
  const match = /\{([^{}]*)\}/.exec(pattern)
  if (match === null) return [pattern]
  const options = match[1].split(',')
  const expanded = []
  for (const option of options) {
    expanded.push(...expandBraces(pattern.slice(0, match.index) + option + pattern.slice(match.index + match[0].length)))
    if (expanded.length >= 32) break
  }
  return expanded.slice(0, 32)
}

/**
 * Match one path against one expanded pattern.
 * @param patternParts - pattern segments.
 * @param pathParts - path segments.
 * @returns whether the whole path matches.
 */
function matchSegments(patternParts, pathParts) {
  const memo = new Map()
  const visit = (patternIndex, pathIndex) => {
    const key = patternIndex * 1_000 + pathIndex
    const cached = memo.get(key)
    if (cached !== undefined) return cached
    let result
    if (patternIndex === patternParts.length) {
      result = pathIndex === pathParts.length
    } else if (patternParts[patternIndex] === '**') {
      result = visit(patternIndex + 1, pathIndex)
        || (pathIndex < pathParts.length && visit(patternIndex, pathIndex + 1))
    } else {
      result = pathIndex < pathParts.length
        && matchSegment(patternParts[patternIndex], pathParts[pathIndex])
        && visit(patternIndex + 1, pathIndex + 1)
    }
    memo.set(key, result)
    return result
  }
  return visit(0, 0)
}

/**
 * Match one path segment against one pattern segment.
 * @param pattern - segment pattern with `*` and `?`.
 * @param value - path segment.
 * @returns whether the segment matches.
 */
function matchSegment(pattern, value) {
  MATCHER_CACHE ??= new Map()
  let matcher = MATCHER_CACHE.get(pattern)
  if (matcher === undefined) {
    const source = pattern
      .replace(/[.+^$()|[\]{}]/g, '\\$&')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
    matcher = new RegExp(`^${source}$`)
    MATCHER_CACHE.set(pattern, matcher)
  }
  return matcher.test(value)
}

/**
 * Build the file filter one `include` glob describes.
 * @param pattern - include pattern, with or without a slash.
 * @returns a predicate over workspace-relative paths.
 */
function includeFilter(pattern) {
  const hasSlash = pattern.includes('/')
  const patterns = expandBraces(pattern).map(part => part.split('/'))
  return (relativePath) => {
    const segments = relativePath.split('/')
    if (hasSlash) return patterns.some(parts => matchSegments(parts, segments))
    const baseName = segments[segments.length - 1] ?? ''
    return patterns.some(parts => parts.length === 1 && matchSegment(parts[0], baseName))
  }
}

/**
 * Parse a model-supplied argument string.
 * @param raw - raw JSON from the tool call.
 * @returns the argument object.
 */
function parseToolArguments(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  const parsed = JSON.parse(raw)
  return isRecord(parsed) ? parsed : {}
}

/**
 * Resolve a model-controlled path and refuse anything outside the workspace.
 *
 * Canonicalizes through the real path when it exists, so a symlink inside the
 * workspace cannot reach outside it.
 * @param root - workspace root.
 * @param requested - model-supplied relative or absolute path.
 * @returns the contained absolute path.
 */
function resolveInWorkspace(root, requested) {
  // The session's cwd and the real path can differ (macOS `/var` is a symlink to
  // `/private/var`), so both sides are canonicalized before containment.
  const canonicalRoot = safeRealpath(root)
  const absolute = resolve(canonicalRoot, requested)
  assertInsideWorkspace(canonicalRoot, absolute)
  const canonical = safeRealpath(absolute)
  assertInsideWorkspace(canonicalRoot, canonical)
  return canonical
}

/**
 * Resolve a path through its symlinks, or return it unchanged when absent.
 * @param target - path to canonicalize.
 * @returns the real path when it exists, otherwise the input.
 */
function safeRealpath(target) {
  try {
    return realpathSync(target)
  } catch {
    return target
  }
}

/**
 * Throw unless a path is the workspace root or below it.
 * @param root - workspace root.
 * @param absolute - candidate path.
 */
function assertInsideWorkspace(root, absolute) {
  const relation = relative(root, absolute)
  if (relation === '') return
  // `relative` yields `..` or `../x` (platform separator) for anything above root.
  if (isAbsolute(relation) || relation.split(/[\\/]/)[0] === '..') {
    throw new Error(`"${absolute}" is outside the workspace root`)
  }
}

/**
 * Render a path relative to the workspace root with POSIX separators.
 * @param root - workspace root.
 * @param absolute - contained path.
 * @returns the relative path, or `.` for the root itself.
 */
function workspaceRelative(root, absolute) {
  const relation = relative(safeRealpath(root), absolute)
  if (relation === '') return '.'
  return relation.split(/[\\/]/).join('/')
}

/**
 * Stat a path, reporting absence as `undefined` and other failures as throws.
 * @param target - path to inspect.
 * @returns the stat result, or undefined.
 */
async function statSafe(target) {
  try {
    return await stat(target)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
    throw error
  }
}

/**
 * Whether a buffer looks binary: a NUL byte in its first 8 KiB.
 * @param buffer - file bytes.
 * @returns whether the file should be treated as binary.
 */
function looksBinary(buffer) {
  const window = buffer.subarray(0, Math.min(buffer.length, 8_192))
  return window.includes(0)
}

/**
 * Clamp one optional integer argument.
 * @param value - candidate value.
 * @param min - smallest accepted value.
 * @param max - largest accepted value.
 * @param fallback - value used when the candidate is absent or not finite.
 * @returns the clamped integer.
 */
function clampInteger(value, min, max, fallback) {
  if (typeof value !== 'number' || Number.isFinite(value) === false) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/**
 * Bound one line and mark the truncation.
 * @param line - raw line.
 * @param limit - maximum characters.
 * @returns the line, marked when cut.
 */
function truncateLine(line, limit) {
  const text = typeof line === 'string' ? line : String(line)
  return text.length <= limit ? text : `${text.slice(0, limit)}… (line truncated)`
}

/**
 * Run one allowlisted read-only git command.
 * @param root - workspace root used as the process directory.
 * @param rawArguments - raw tool arguments.
 * @param signal - cancellation forwarded to the process.
 * @returns output text and failure state.
 */
async function runGitInspection(root, rawArguments, signal) {
  const args = parseToolArguments(rawArguments)
  const command = typeof args.command === 'string' ? args.command : ''
  const allowed = GIT_FLAGS[command]
  if (allowed === undefined) {
    return { isError: true, text: `"${command}" is not a read-only git command. Use one of ${GIT_COMMANDS.join(', ')}.` }
  }
  const extra = Array.isArray(args.args) ? args.args : []
  for (const arg of extra) {
    if (typeof arg !== 'string' || arg.length === 0 || arg.length > 200) {
      return { isError: true, text: 'git arguments must be short, non-empty strings' }
    }
    if (arg.startsWith('--output')) return { isError: true, text: 'git cannot be asked to write its output to a file' }
    if (arg.startsWith('-') && arg !== '--' && allowed.has(arg) === false) {
      return { isError: true, text: `git ${command} refuses the flag "${arg}"` }
    }
  }
  const argv = [command, ...extra]
  const outcome = await execGit(root, argv, signal)
  return {
    isError: outcome.code !== 0,
    text: truncateText(outcome.text, MAX_TOOL_RESULT_CHARS),
    label: `git ${argv.join(' ')}`,
  }
}

/**
 * Spawn one git process without a shell and with prompts and locks disabled.
 * @param root - working directory.
 * @param argv - subcommand and arguments.
 * @param signal - cancellation.
 * @returns exit code and combined output.
 */
function execGit(root, argv, signal) {
  return new Promise((resolvePromise) => {
    execFile('git', argv, {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BYTES,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_PAGER: 'cat',
        GIT_CONFIG_NOSYSTEM: '1',
        LC_ALL: 'C',
      },
      signal,
    }, (error, stdout, stderr) => {
      const combined = `${stdout ?? ''}${stderr ?? ''}`.trim()
      const code = error === null || error === undefined
        ? 0
        : typeof error.code === 'number' ? error.code : 1
      resolvePromise({ code, text: combined === '' ? '(git produced no output)' : combined })
    }).on('error', () => {})
  })
}

/**
 * Bound one string to a character limit.
 * @param text - candidate text.
 * @param limit - maximum characters.
 * @returns the text, marked when truncated.
 */
function truncateText(text, limit) {
  if (typeof text !== 'string') return ''
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n… truncated (${text.length - limit} more characters)`
}

/**
 * Empty one thread and delete the attachment files it owned.
 *
 * Only the thread's transcript, its summary, and files inside the plugin's own
 * attachment directory are touched: workspaces, `workspaceOpenState`, settings,
 * and every other thread are left exactly as they were.
 * @param store - thread store owning the attachments directory.
 * @param thread - thread to clear.
 * @returns how many messages were removed.
 */
async function clearThreadMessages(store, thread) {
  const cleared = thread.messages.length
  const directory = store.attachmentDir()
  for (const message of thread.messages) {
    for (const attachment of Array.isArray(message.attachments) ? message.attachments : []) {
      if (typeof attachment?.path !== 'string' || attachment.path.startsWith(`${directory}/`) === false) continue
      try {
        await unlink(attachment.path)
      } catch {
        /* an already-missing file is fine */
      }
    }
  }
  thread.messages = []
  return cleared
}

/**
 * Summarize a thread and reset its transcript to that summary.
 * @param llm - the `llm` service.
 * @param thread - thread record.
 * @param config - resolved plugin config.
 * @returns the summary text.
 */
async function compactThread(llm, thread, config) {
  const transcript = thread.messages
    .filter(message => message.role === 'user' || message.role === 'assistant')
    .map(message => `${message.role === 'user' ? 'USER' : 'ORCHESTRATOR'}: ${message.text}`)
    .join('\n\n')
  const fallback = () => `${thread.messages.length} earlier messages were dropped without a summary (the model could not be reached).`
  if (transcript.trim() === '') {
    thread.summary = ''
    thread.messages = []
    return ''
  }
  const summary = await runSummary(llm, thread, config, [
    'Summarize the orchestrator conversation below for your own future reference.',
    'Keep decisions, constraints, the agreed plan, open questions, and file or module names that matter.',
    'Write at most 200 words of plain prose. Do not answer the conversation or add new advice.',
    '',
    transcript.slice(-24_000),
  ].join('\n'))
  thread.summary = summary ?? fallback()
  thread.messages = []
  thread.updatedAt = Date.now()
  return thread.summary
}

/**
 * Summarize an idea thread so it can be injected into the workspace thread.
 * @param llm - the `llm` service.
 * @param thread - the idea thread.
 * @param config - resolved plugin config.
 * @returns the summary to inject.
 */
async function summarizeIdea(llm, thread, config) {
  const transcript = thread.messages
    .filter(message => message.role === 'user' || message.role === 'assistant')
    .map(message => `${message.role === 'user' ? 'USER' : 'ORCHESTRATOR'}: ${message.text}`)
    .join('\n\n')
  if (transcript.trim() === '') return `Idea "${thread.title}" has no content yet.`
  const summary = await runSummary(llm, thread, config, [
    'Turn the brainstorming conversation below into a compact project brief.',
    'Cover: the goal, the intended users, the proposed architecture or stack, the first concrete milestones, and the open questions.',
    'Write it as a short spec of at most 250 words that a coding agent can start from. Do not add new advice.',
    '',
    transcript.slice(-24_000),
  ].join('\n'))
  return summary ?? `Idea "${thread.title}" could not be summarized because the model was unreachable.\n\n${transcript.slice(-4_000)}`
}

/**
 * One summarization request that never throws.
 * @param llm - the `llm` service.
 * @param thread - thread whose selection is used.
 * @param config - resolved plugin config.
 * @param prompt - the user prompt.
 * @returns the trimmed summary text, or undefined on failure.
 */
async function runSummary(llm, thread, config, prompt) {
  if (llm === undefined) return undefined
  const provider = thread.provider
  const model = thread.model
  if (!provider || !model) return undefined
  let text = ''
  try {
    for await (const chunk of llm.stream({
      provider,
      model,
      sessionId: thread.routingSessionId,
      system: 'You compress working notes. Reply with the summary only.',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: 700,
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) return undefined
    }
  } catch {
    return undefined
  }
  const trimmed = text.trim()
  return trimmed === '' ? undefined : trimmed
}

/* ----------------------------------------------------------------- store -- */

/**
 * Open the durable thread store.
 * @param ctx - Host context, used for the log only.
 * @param log - plugin logger.
 * @returns the store facade.
 */
function createStore(ctx, log) {
  const home = firstString(process.env.DSH_HOME) ?? join(homedir(), '.dsh')
  const directory = join(home, 'orchestrator')
  const file = join(directory, 'threads.v1.json')
  const data = { version: STORE_VERSION, threads: {}, settings: {}, workspaceOpenState: {} }
  let opening
  let writing = Promise.resolve()

  const facade = {
    /** Read the file once, tolerate absence, and validate the generation. */
    load() {
      opening ??= (async () => {
        try {
          const parsed = JSON.parse(await readFile(file, 'utf8'))
          // Version 1 predates per-thread effort; its threads load with the
          // omit sentinel and are rewritten as version 2 on the next save.
          if (isRecord(parsed) && (parsed.version === 1 || parsed.version === STORE_VERSION) && isRecord(parsed.threads)) {
            data.version = STORE_VERSION
            for (const [id, thread] of Object.entries(parsed.threads)) {
              const normalized = normalizeThread(thread, id)
              if (normalized !== undefined) data.threads[id] = normalized
            }
            if (isRecord(parsed.settings)) Object.assign(data.settings, parsed.settings)
            if (isRecord(parsed.workspaceOpenState)) {
              for (const [key, value] of Object.entries(parsed.workspaceOpenState)) {
                if (typeof value === 'boolean') data.workspaceOpenState[key] = value
              }
            }
          }
        } catch (error) {
          if (error?.code !== 'ENOENT') log.warn('store unreadable, starting empty: %s', messageOf(error))
        }
        return data
      })()
      return opening
    },
    /** All threads, newest first. */
    all() {
      return Object.values(data.threads)
    },
    /** One thread by id. */
    thread(id) {
      return typeof id === 'string' ? data.threads[id] : undefined
    },
    /** Insert a thread and return it. */
    add(thread) {
      data.threads[thread.id] = thread
      return thread
    },
    /** Remove a thread, reporting whether it existed. */
    remove(id) {
      if (typeof id !== 'string' || data.threads[id] === undefined) return false
      delete data.threads[id]
      return true
    },
    /**
     * Whether the Orchestrator pane was open in one workspace.
     * @param key - workspace path.
     * @returns the recorded value; anything unseen is closed.
     */
    isWorkspaceOpen(key) {
      return typeof key === 'string' && data.workspaceOpenState[key] === true
    },
    /**
     * Record the Orchestrator pane state for one workspace.
     * @param key - workspace path.
     * @param open - whether the pane should stay open there.
     */
    setWorkspaceOpen(key, open) {
      if (typeof key !== 'string' || key === '') return
      data.workspaceOpenState[key] = open === true
    },
    /** The raw per-workspace map, for diagnostics and tests. */
    workspaceOpenState() {
      return { ...data.workspaceOpenState }
    },
    /** Directory holding this plugin's uploaded attachment bytes. */
    attachmentDir() {
      return join(directory, ATTACHMENT_DIR)
    },
    /** Persist the whole store, serialized against concurrent writers. */
    save() {
      writing = writing.then(async () => {
        await mkdir(directory, { recursive: true })
        const temporary = `${file}.${process.pid}.tmp`
        await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
        await rename(temporary, file)
      }).catch((error) => {
        log.warn('store write failed: %s', messageOf(error))
      })
      return writing
    },
  }
  return facade
}

/**
 * Validate one stored thread, dropping records this version cannot read.
 * @param value - stored value.
 * @param id - key the value was stored under.
 * @returns a normalized thread, or undefined.
 */
function normalizeThread(value, id) {
  if (!isRecord(value)) return undefined
  const mode = value.mode === 'idea' ? 'idea' : 'workspace'
  if (mode === 'workspace' && typeof value.workspacePath !== 'string') return undefined
  const messages = Array.isArray(value.messages)
    ? value.messages.map(normalizeMessage).filter(message => message !== undefined)
    : []
  const fallbackName = mode === 'workspace' ? firstString(basename(value.workspacePath)) ?? value.workspacePath : 'New idea'
  return {
    id,
    mode,
    title: firstString(value.title) ?? fallbackName,
    workspacePath: mode === 'workspace' ? value.workspacePath : null,
    workspaceName: mode === 'workspace' ? firstString(value.workspaceName) ?? fallbackName : null,
    provider: firstString(value.provider) ?? '',
    model: firstString(value.model) ?? '',
    effort: firstString(value.effort) ?? '',
    routingSessionId: firstString(value.routingSessionId) ?? newRoutingSessionId(),
    summary: firstString(value.summary) ?? '',
    messages,
    createdAt: numberOr(value.createdAt, Date.now()),
    updatedAt: numberOr(value.updatedAt, Date.now()),
  }
}

/**
 * Validate one stored message.
 * @param value - stored value.
 * @returns a normalized message, or undefined.
 */
function normalizeMessage(value) {
  if (!isRecord(value)) return undefined
  const role = value.role === 'assistant' ? 'assistant' : value.role === 'user' ? 'user' : undefined
  if (role === undefined || typeof value.text !== 'string') return undefined
  return {
    id: firstString(value.id) ?? `m_${randomUUID()}`,
    role,
    text: value.text,
    at: numberOr(value.at, Date.now()),
    ...(firstString(value.provider) ? { provider: firstString(value.provider) } : {}),
    ...(firstString(value.model) ? { model: firstString(value.model) } : {}),
    ...(firstString(value.source) ? { source: firstString(value.source) } : {}),
    ...(firstString(value.sourceThreadId) ? { sourceThreadId: firstString(value.sourceThreadId) } : {}),
    ...(value.interrupted === true ? { interrupted: true } : {}),
    ...(Array.isArray(value.attachments) ? { attachments: value.attachments.map(normalizeAttachment).filter(Boolean) } : {}),
  }
}

/**
 * Validate one stored attachment record.
 * @param value - stored value.
 * @returns the normalized record, or undefined.
 */
function normalizeAttachment(value) {
  if (isRecord(value) === false || typeof value.path !== 'string') return undefined
  return {
    id: firstString(value.id) ?? `att_${randomUUID()}`,
    name: sanitizeAttachmentName(value.name),
    mimeType: firstString(value.mimeType) ?? 'application/octet-stream',
    size: numberOr(value.size, 0),
    path: value.path,
    isImage: value.isImage === true,
    ...(firstString(value.dataUrl) ? { dataUrl: value.dataUrl } : {}),
    ...(isRecord(value.imageRef) ? { imageRef: value.imageRef } : {}),
  }
}

/**
 * Find or create the single thread a workspace owns.
 *
 * A first visit persists the new thread immediately, so a panel opened and left
 * without a message still leaves that workspace one stable thread identity.
 * @param store - thread store.
 * @param workspace - resolved workspace.
 * @param selection - default provider/model.
 * @returns the thread record.
 */
async function ensureWorkspaceThread(store, workspace, selection, llm) {
  const existing = store.all()
    .filter(thread => thread.mode === 'workspace' && thread.workspacePath === workspace.path)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (existing !== undefined) {
    existing.workspaceName = workspace.name
    return existing
  }
  const now = Date.now()
  const effort = await normalizeEffort(llm, selection.provider, selection.model, selection.effort ?? '')
  const created = store.add({
    id: `th_${randomUUID()}`,
    mode: 'workspace',
    title: workspace.name,
    workspacePath: workspace.path,
    workspaceName: workspace.name,
    provider: selection.provider,
    model: selection.model,
    effort,
    routingSessionId: newRoutingSessionId(),
    summary: '',
    messages: [],
    createdAt: now,
    updatedAt: now,
  })
  await store.save()
  return created
}

/**
 * Create a workspace-independent idea thread.
 * @param store - thread store.
 * @param selection - default provider/model.
 * @param title - optional title.
 * @returns the thread record.
 */
async function createIdeaThread(store, selection, title, llm) {
  const now = Date.now()
  const effort = await normalizeEffort(llm, selection.provider, selection.model, selection.effort ?? '')
  return store.add({
    id: `th_${randomUUID()}`,
    mode: 'idea',
    title: firstString(title) ?? 'New idea',
    workspacePath: null,
    workspaceName: null,
    provider: selection.provider,
    model: selection.model,
    effort,
    routingSessionId: newRoutingSessionId(),
    summary: '',
    messages: [],
    createdAt: now,
    updatedAt: now,
  })
}

/**
 * Summaries of every idea thread, newest activity first.
 * @param store - thread store.
 * @returns thread summaries for the drawer.
 */
function listIdeaThreads(store) {
  return store.all()
    .filter(thread => thread.mode === 'idea')
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(thread => toSummary(thread))
}

/**
 * The wire form of a thread.
 * @param thread - thread record.
 * @returns the Client-facing view.
 */
function toView(thread) {
  return {
    ...toSummary(thread),
    summary: thread.summary ?? '',
    messages: thread.messages.map(toMessage),
  }
}

/**
 * The wire form of a thread summary.
 * @param thread - thread record.
 * @returns identity and selection facts.
 */
function toSummary(thread) {
  return {
    id: thread.id,
    mode: thread.mode,
    title: thread.title,
    workspacePath: thread.workspacePath,
    workspaceName: thread.workspaceName,
    provider: thread.provider,
    model: thread.model,
    effort: thread.effort ?? '',
    messageCount: thread.messages.length,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  }
}

/**
 * The wire form of one message.
 * @param message - message record.
 * @returns the Client-facing view.
 */
function toMessage(message) {
  return {
    id: message.id,
    role: message.role,
    text: message.text,
    at: message.at,
    ...(message.provider ? { provider: message.provider } : {}),
    ...(message.model ? { model: message.model } : {}),
    ...(message.source ? { source: message.source } : {}),
    ...(message.sourceThreadId ? { sourceThreadId: message.sourceThreadId } : {}),
    ...(message.interrupted === true ? { interrupted: true } : {}),
    ...(Array.isArray(message.attachments) && message.attachments.length > 0
      ? { attachments: message.attachments.map(toAttachment) }
      : {}),
  }
}

/**
 * The wire form of one attachment: metadata, its path, and an image thumbnail.
 * @param attachment - stored attachment record.
 * @returns the Client-facing record.
 */
function toAttachment(attachment) {
  return {
    id: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    size: attachment.size,
    path: attachment.path,
    isImage: attachment.isImage === true,
    ...(attachment.dataUrl ? { dataUrl: attachment.dataUrl } : {}),
  }
}

/* ---------------------------------------------------------------- helpers -- */

/**
 * Read and parse a JSON request body.
 * @param req - incoming request.
 * @returns the parsed object, or an empty object.
 */
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(text)
        resolve(isRecord(parsed) ? parsed : {})
      } catch {
        reject(new Error('request body is not valid JSON'))
      }
    })
    req.on('error', reject)
  })
}

/**
 * Write one JSON response.
 * @param res - response to own.
 * @param status - HTTP status.
 * @param value - JSON-serializable payload.
 */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * Call a function that may not exist, swallowing failures.
 * @param operation - the call.
 * @returns its value, or undefined.
 */
function safeCall(operation) {
  try {
    return operation()
  } catch {
    return undefined
  }
}

/**
 * Normalize a failure carried by a terminal finish chunk.
 * @param failure - the finish failure.
 * @param aborted - whether the stream was aborted.
 * @returns a message and optional code.
 */
function failureOf(failure, aborted) {
  if (isRecord(failure)) {
    const code = firstString(failure.code)
    const message = firstString(failure.message) ?? (aborted ? 'the request was aborted' : 'the model request failed')
    return { message, ...(code === undefined ? {} : { code }) }
  }
  return { message: aborted ? 'the request was aborted' : 'the model request failed' }
}

/**
 * A human-readable error message.
 * @param error - anything thrown.
 * @returns its message.
 */
function messageOf(error) {
  if (error instanceof Error) return error.message
  if (isRecord(error) && typeof error.message === 'string') return error.message
  return String(error)
}

/** @param value - candidate. @returns whether it is a plain object. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Mint the stable session identity a thread's provider requests carry.
 * @returns a Session-shaped id that no DSH Session owns.
 */
function newRoutingSessionId() {
  return `session-${randomUUID()}`
}

/** @param value - candidate. @returns the first non-empty string. */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

/** @param value - candidate. @param fallback - value used when it is not a finite number. @returns a number. */
function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * Clamp a user title.
 * @param value - candidate title.
 * @param fallback - title used when the candidate is empty.
 * @returns a bounded title.
 */
function normalizeTitle(value, fallback) {
  const title = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
  if (title === '') return fallback
  return title.length > 80 ? `${title.slice(0, 77)}…` : title
}

/**
 * Derive a thread title from a first answer.
 * @param text - assistant text.
 * @returns a short title.
 */
function deriveTitle(text) {
  const line = text.split('\n').map(part => part.trim()).find(part => part !== '') ?? ''
  const cleaned = line.replace(/^[#*\-\d.\s]+/, '').trim()
  const source = cleaned === '' ? line : cleaned
  return source.length > 60 ? `${source.slice(0, 57)}…` : source || 'New idea'
}
