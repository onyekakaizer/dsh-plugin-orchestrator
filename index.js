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
import { realpathSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'

/** Absolute route the Client half calls. */
const ROUTE_PATH = '/orchestrator'
/** Store generation written into the data file; a mismatch starts a fresh store. */
const STORE_VERSION = 1
/** Largest request body accepted, in bytes. */
const MAX_BODY_BYTES = 1_000_000
/** Cap on a single stored message's length. */
const MAX_MESSAGE_CHARS = 24_000
/** Defaults merged under the bundle row's `config`. */
const DEFAULT_CONFIG = { maxTokens: 1600, historyLimit: 30 }

/**
 * The only built-in registry tools the Orchestrator may call.
 *
 * These three are the shipped read-only inspection tools: `read` opens a file,
 * `glob` discovers paths, `grep` searches contents. Every mutating sibling in
 * the same registries (`write`, `edit`, `apply_patch`, `bash`, `pwsh`,
 * `terminal_*`, `str_replace_editor`, `create_worktree`) is deliberately absent
 * from this allowlist, so the loop cannot reach it.
 */
const INSPECTION_TOOLS = ['read', 'glob', 'grep']
/** Read-only subcommands of `git` the native inspection tool accepts. */
const GIT_COMMANDS = ['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files']
/** Model rounds per turn, including the final answer round. */
const MAX_TOOL_ROUNDS = 4
/** Tool calls allowed across one turn. */
const MAX_TOOL_CALLS = 10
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
  }

  switch (op) {
    case 'bootstrap': {
      await store.load()
      const workspace = resolveWorkspace(services, body.sessionId)
      const workspaceThread = workspace === undefined
        ? null
        : toView(await ensureWorkspaceThread(store, workspace, defaultSelection(services)))
      sendJson(res, 200, {
        ok: true,
        workspace: workspace ?? null,
        workspaceThread,
        ideaThreads: listIdeaThreads(store),
        models: await modelCatalog(services.llm),
        defaults: defaultSelection(services),
        limits: { maxTokens: config.maxTokens, historyLimit: config.historyLimit },
      })
      return
    }
    case 'workspaceThread': {
      await store.load()
      const workspace = resolveWorkspace(services, body.sessionId)
      if (workspace === undefined) {
        sendJson(res, 200, { ok: true, workspace: null, thread: null })
        return
      }
      const thread = await ensureWorkspaceThread(store, workspace, defaultSelection(services))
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
    case 'createIdea': {      await store.load()
      const thread = createIdeaThread(store, defaultSelection(services), body.title)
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
      const workspace = resolveWorkspace(services, body.sessionId)
      if (workspace === undefined) {
        sendJson(res, 200, { ok: false, error: 'no workspace is open in the left sidebar' })
        return
      }
      const target = await ensureWorkspaceThread(store, workspace, defaultSelection(services))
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
      if (text === '') {
        sendJson(res, 400, { ok: false, error: 'empty message' })
        return
      }
      await streamReply(ctx, log, store, running, config, services, thread, body, text, res)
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
async function streamReply(ctx, log, store, running, config, services, thread, body, text, res) {
  const llm = services.llm
  if (llm === undefined) {
    sendJson(res, 503, { ok: false, error: 'the llm service is not mounted in this profile' })
    return
  }
  const workspace = thread.mode === 'workspace'
    ? resolveWorkspace(services, body.sessionId)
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
  const userMessage = {
    id: `m_${randomUUID()}`,
    role: 'user',
    text,
    at: now,
    ...(workspace === undefined ? {} : { workspacePath: workspace.path }),
  }
  thread.messages.push(userMessage)
  thread.updatedAt = now
  emit({ type: 'accepted', userMessage: toMessage(userMessage), thread: toView(thread) })

  let answer = ''
  let failure
  try {
    const turn = await runOrchestratorTurn({
      ctx,
      llm,
      thread,
      selection,
      workspace,
      worker,
      services,
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      config,
      emit,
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

/* ---------------------------------------------------------------- models -- */

/**
 * Read the configured provider/model catalog.
 * @param llm - the `llm` service, when mounted.
 * @returns provider groups with their advertised models.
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
    groups.push({
      id: provider.id,
      name: provider.name ?? provider.id,
      models: models.map(model => ({
        id: model.id,
        name: model.name ?? model.id,
        ...(typeof model.description === 'string' ? { description: model.description } : {}),
      })),
    })
  }
  return groups
}

/**
 * The deployment default selection, when the service exposes one.
 * @param services - lazily read Host services.
 * @returns provider and model ids, possibly empty.
 */
function defaultSelection(services) {
  const selection = safeCall(() => services.agentDefaultModel?.currentSelection()) ?? {}
  const provider = firstString(selection.provider, selection.providerId, selection.providerID)
  const model = firstString(selection.model, selection.modelId, selection.modelID)
  return { provider, model }
}

/**
 * The selection a thread uses, falling back to the deployment default.
 * @param thread - thread record.
 * @param services - lazily read Host services.
 * @returns the effective provider and model ids.
 */
function threadSelection(thread, services) {
  const fallback = defaultSelection(services)
  return {
    provider: thread.provider || fallback.provider,
    model: thread.model || fallback.model,
  }
}

/* -------------------------------------------------------------- workspace -- */

/**
 * Resolve the workspace the left sidebar is showing from the on-screen Session.
 * @param services - lazily read Host services.
 * @param sessionId - the Session id the Client half reports.
 * @returns the workspace identity, or undefined when it cannot be resolved.
 */
function resolveWorkspace(services, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const session = safeCall(() => services.sessions?.get(sessionId))
  if (session === undefined || session === null) return undefined
  const path = firstString(session.header?.cwd, session.cwd)
  if (path === undefined || path === '') return undefined
  const registered = safeCall(() => services.workspaceRegistry?.list())
  const known = Array.isArray(registered) ? registered.find(entry => entry?.path === path) : undefined
  return {
    key: path,
    path,
    name: firstString(known?.title) ?? basename(path) ?? path,
  }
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
  const { mode, workspace, worker, context, summary, tools } = input
  const root = workspace?.path ?? 'an unknown folder'
  const canInspect = tools.length > 0
  const shared = [
    'You are "Orchestrator", a panel inside the DeepSeek Harness right sidebar.',
    "Answer in the user's language. Be concrete and compact: short paragraphs, numbered plans, and explicit next actions instead of preamble.",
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
          'Your tools are strictly read-only: they can list, read, search, and inspect git history. They cannot write, edit, delete, stage, commit, or run shell commands.',
          'Only draft an instruction for the left worker session when the user wants changes executed, code written, or a mutating command run. Then say what the change is and offer the draft, because "Send to left session" dispatches it there.',
        ].join('\n')
        : 'You have no inspection tools in this profile, so answer from the context below and from the user\'s message. When a request needs files inspected, say so and offer a draft for the worker session.',
    )
    if (worker !== undefined) {
      shared.push(
        '',
        'ACTIVE WORKER SESSION (left sidebar, secondary context — the project directory is primary):',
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
    if (session?.header?.cwd !== workspace.path) continue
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
 * Turn the stored transcript into provider messages.
 * @param thread - thread record.
 * @param limit - how many trailing turns to send.
 * @returns request messages, oldest first.
 */
function requestMessages(thread, limit) {
  const turns = thread.messages.filter(message => message.role === 'user' || message.role === 'assistant')
  const window = turns.slice(Math.max(0, turns.length - Math.max(2, limit)))
  const messages = []
  for (const message of window) {
    if (typeof message.text !== 'string' || message.text.trim() === '') continue
    messages.push({ role: message.role, content: [{ type: 'text', text: message.text }] })
  }
  return messages
}

/* ---------------------------------------------------------- inspection -- */

/** Model-facing descriptions of the three registry tools this loop exposes. */
const INSPECTION_DESCRIPTIONS = {
  read: 'Read a UTF-8 text file from the project and return line-numbered content. '
    + 'Paths are relative to the workspace root; anything outside it is refused.',
  glob: 'Find files (not directories) whose paths match a glob pattern, including hidden and ignored files. '
    + 'Paths are relative to the workspace root; a pattern with no "/" matches the basename at any depth.',
  grep: 'Search project file contents with a ripgrep regular expression. Returns matching lines with line numbers, '
    + 'grouped by file. Paths are relative to the workspace root.',
}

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

/**
 * Run one orchestrator turn: stream the answer, execute read-only inspection
 * calls the model asks for, and continue until it answers or the round budget
 * ends.
 *
 * Only `INSPECTION_TOOLS` from the registry plus the native `git` tool are ever
 * presented or executed. Tool traffic stays inside this turn: the durable
 * transcript keeps the user message and the final assistant text only, so a
 * later turn never replays a dangling tool call.
 * @param input - thread, selection, workspace, services, config, emit and signal.
 * @returns the combined answer text and any terminal failure.
 */
async function runOrchestratorTurn(input) {
  const { ctx, llm, thread, selection, workspace, worker, services, sessionId, config, emit, signal } = input
  const root = workspace?.path
  const inspection = root === undefined
    ? { specs: [], names: new Set(), root: undefined }
    : buildInspection(ctx, root)
  const context = workspace === undefined ? undefined : workspaceContext(services, workspace, sessionId)
  const system = systemPrompt({
    mode: thread.mode,
    workspace,
    worker,
    context,
    summary: thread.summary,
    tools: inspection.specs.map(spec => spec.name),
  })
  const working = requestMessages(thread, config.historyLimit)
  const maxTokens = Math.max(256, Number(config.maxTokens) || DEFAULT_CONFIG.maxTokens)
  let text = ''
  let failure
  let toolCalls = 0

  for (let round = 1; round <= MAX_TOOL_ROUNDS; round += 1) {
    let roundText = ''
    const calls = []
    let finish
    let roundFailure
    const request = {
      provider: selection.provider,
      model: selection.model,
      // Some provider routes require a stable session identity for routing and
      // prompt-cache reuse; an orchestrator thread is not a DSH Session, so it
      // carries its own.
      sessionId: thread.routingSessionId,
      system,
      messages: working,
      maxTokens,
      signal,
      ...(inspection.specs.length > 0 ? { tools: inspection.specs } : {}),
    }
    for await (const chunk of llm.stream(request)) {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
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
    if (calls.length === 0) break

    working.push({
      role: 'assistant',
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
        outcome = await invokeInspection({ ctx, root, call, signal })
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

  return { text, failure }
}

/**
 * Present the read-only inspection tools available in this composition.
 * @param ctx - Host context carrying the tool registry.
 * @param root - the workspace root every tool is scoped to.
 * @returns model-facing schemas and the callable name set.
 */
function buildInspection(ctx, root) {
  const specs = []
  const names = new Set()
  const tools = safeCall(() => ctx.get('tools'))
  for (const name of INSPECTION_TOOLS) {
    const definition = safeCall(() => tools?.get(name))
    if (definition === undefined || definition === null) continue
    specs.push({
      name,
      description: INSPECTION_DESCRIPTIONS[name] ?? definition.description ?? name,
      parameters: definition.parameters ?? { type: 'object', properties: {}, additionalProperties: false },
    })
    names.add(name)
  }
  specs.push(GIT_TOOL)
  names.add('git')
  return { specs, names, root }
}

/**
 * Execute one model-requested inspection call.
 * @param input - Host context, workspace root, the call, and cancellation.
 * @returns rendered model-facing text and its failure state.
 */
async function invokeInspection(input) {
  const { ctx, root, call, signal } = input
  try {
    if (call.name === 'git') return await runGitInspection(root, call.arguments, signal)
    const tools = safeCall(() => ctx.get('tools'))
    const definition = safeCall(() => tools?.get(call.name))
    if (definition === undefined || definition === null) return { isError: true, text: `unknown tool "${call.name}"` }
    const args = scopeToolArguments(call.name, parseToolArguments(call.arguments), root)
    const target = relative(safeRealpath(root), call.name === 'read' ? args.file_path : args.path)
    const batch = await tools.execute({
      calls: [{ type: 'tool-call', id: call.id, name: call.name, arguments: JSON.stringify(args) }],
      signal,
    })
    const result = batch?.results?.[0]?.result
    if (result === undefined) return { isError: true, text: `the ${call.name} tool returned no result` }
    const blocks = Array.isArray(result.content) ? result.content : []
    const rendered = blocks
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
      .trim()
    const text = rendered === ''
      ? (result.isError === true ? 'the tool failed without a message' : '(no output)')
      : rendered
    return {
      isError: result.isError === true,
      text,
      label: `${call.name} ${target === '' ? '.' : target}`,
    }
  } catch (error) {
    return { isError: true, text: messageOf(error), label: call.name }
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
 * Rewrite model paths so the registry tools run inside the workspace root.
 * @param name - tool name.
 * @param args - parsed arguments.
 * @param root - workspace root.
 * @returns arguments carrying absolute, contained paths.
 */
function scopeToolArguments(name, args, root) {
  if (name === 'read') {
    const requested = typeof args.file_path === 'string' ? args.file_path.trim() : ''
    if (requested === '') throw new Error('read needs a file_path')
    return { ...args, file_path: resolveInWorkspace(root, requested) }
  }
  const target = typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim() : '.'
  return { ...args, path: resolveInWorkspace(root, target) }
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
  const data = { version: STORE_VERSION, threads: {}, settings: {} }
  let opening
  let writing = Promise.resolve()

  const facade = {
    /** Read the file once, tolerate absence, and validate the generation. */
    load() {
      opening ??= (async () => {
        try {
          const parsed = JSON.parse(await readFile(file, 'utf8'))
          if (isRecord(parsed) && parsed.version === STORE_VERSION && isRecord(parsed.threads)) {
            for (const [id, thread] of Object.entries(parsed.threads)) {
              const normalized = normalizeThread(thread, id)
              if (normalized !== undefined) data.threads[id] = normalized
            }
            if (isRecord(parsed.settings)) Object.assign(data.settings, parsed.settings)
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
async function ensureWorkspaceThread(store, workspace, selection) {
  const existing = store.all()
    .filter(thread => thread.mode === 'workspace' && thread.workspacePath === workspace.path)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (existing !== undefined) {
    existing.workspaceName = workspace.name
    return existing
  }
  const now = Date.now()
  const created = store.add({
    id: `th_${randomUUID()}`,
    mode: 'workspace',
    title: workspace.name,
    workspacePath: workspace.path,
    workspaceName: workspace.name,
    provider: selection.provider,
    model: selection.model,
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
function createIdeaThread(store, selection, title) {
  const now = Date.now()
  return store.add({
    id: `th_${randomUUID()}`,
    mode: 'idea',
    title: firstString(title) ?? 'New idea',
    workspacePath: null,
    workspaceName: null,
    provider: selection.provider,
    model: selection.model,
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
