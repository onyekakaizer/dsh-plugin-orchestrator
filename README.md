# Orchestrator for DeepSeek Harness

A persistent AI orchestrator in the **right sidebar** of the DeepSeek Harness web GUI.
It keeps one project-management thread per workspace, adds a separate brainstorming
space for ideas, and can hand any reply straight to the worker session you are looking at.

![The Orchestrator tab in the right sidebar](docs/preview.svg)

![The Orchestrator panel in a real session](docs/panel-in-session.webp)

The right panel is the Orchestrator running beside a live worker session in another workspace.

## What it adds

The bundle registers a right-Sidebar tab type (`orchestrator`) and renders the whole panel
through `sidebar.right.pane.tab`. Nothing in the shipped UI is replaced.

### Chrome

The transcript starts directly under DSH's own right-sidebar tab strip. There is no second
title bar inside the panel. The composer block at the bottom holds:

- **Utility bar** (above the composer): the **Workspace | Idea** switch and, in Workspace mode,
  the **Project & session status** chip on the left; in Idea mode the **Promote** dropdown and a
  `⋯` overflow menu holding **Compact thread** on the right.
- **Footer** (below the composer): the active context on the left (`Profilo` in Workspace mode
  or `Brainstorming` in Idea mode) and, on the right, the **model picker** next to **Send**.
  The picker is an upward popover listing every configured provider and model, marking the
  current one with a checkmark and closing on selection, Escape, or an outside press. The
  choice is stored on the thread, so a workspace thread and an idea thread can run on
  different models.
- **Composer**: a compact two-line textarea that grows with typed or pasted multi-line prompts up
  to 180 px, then scrolls inside itself. It returns to the compact height when a message is sent
  or cleared, and re-measures after a draft restore.
- **Compact thread**: from the overflow menu and after a confirmation, summarize the thread with
  the selected model, keep the summary as a collapsible carry-over banner, and reset the
  transcript.
- **Clear thread**: also in the overflow menu, it deletes every message in the visible Workspace
  or Idea thread and removes the attachment files those messages owned. The thread record, its
  model selection, the per-workspace pane state, settings and every other thread are untouched,
  and no workspace folder is written to.
- **Jump to latest**: a floating circular control appears at the transcript's bottom right once
  you scroll more than 48 px away from the newest row. Clicking it returns to the newest row and
  the control hides itself.
- **Drawn tooltips**: the DSH webview does not render native `title` tooltips, so the dispatch,
  copy, attach, regenerate, and jump controls plus attachment chips carry `data-tip` text and the
  panel draws one small tooltip above the hovered control. It clears when the pointer leaves, the
  transcript scrolls, or Escape is pressed.

### Workspace mode

- One continuous thread per workspace folder. There is no conversation list: the panel always
  shows the thread bound to the workspace you opened in the left sidebar.
- The thread is keyed by the workspace path, not by a session, so creating, switching, or
  deleting worker sessions inside that workspace never interrupts it.
- **Read-only project inspection.** The Orchestrator can look at the project itself instead of
  asking you to paste results. On every Workspace turn it is offered exactly four tools, all
  fenced to the workspace root:

  | Tool | What it does |
  | --- | --- |
  | `read` | UTF-8 file contents, line-numbered, with `offset`/`limit` paging |
  | `glob` | workspace-relative paths matching `*`, `?`, `**`, `{a,b}` |
  | `grep` | `path:line: content` matches for a JavaScript regular expression |
  | `git` | `status`, `diff`, `log`, `show`, `rev-parse`, `ls-files` |

  All four are implemented inside `index.js`: no shell, and no use of the Agent-bound tool
  executor. (`ctx.tools.execute()` needs a model step and failed headlessly with
  `Cannot read properties of undefined (reading 'replayState')`.) `glob` and `grep` skip
  `.git`, `node_modules`, `target`, `dist`, and `build`, and read `build` only when the request
  names it. `read` refuses binary files and reversibly large files. `git` is spawned without a
  shell, with prompts and optional locks disabled, and every flag outside a per-command read-only
  allowlist is refused (`--output`, `-c`, `--upload-pack`, …). Model-supplied paths are resolved,
  canonicalized, and rejected when they leave the workspace root: a `../` or symlink escape
  fails closed, and directory walks never follow symlinks.
- **Automatic onboarding.** A fresh workspace thread opens with a project briefing instead of
  waiting for a first question. The prompt requires the model to call the file-reading tools
  before writing.
- **No preamble-only stalls.** Every tool-capable workspace turn uses the same multi-step loop,
  whether it is the automatic onboarding, a prompt typed into the composer, or a quick action.
  The inspection tools are bound on each model request and their results are fed back until the
  model answers. Preamble detection is structural rather than a phrase list: a reply under
  300 characters, or one that ends on future/progressive inspection framing, with no headings,
  code, list, table or quote and with no tool call in that round is treated as a stalled
  announcement. The Host silently continues it up to three times, keeps the running spinner
  active, and strips the stalled preamble from the final answer. Short real answers such as
  "Yes, that looks right." or "I can see the files." pass through untouched.
- The selected model also sees lightweight project context each turn: the workspace name and
  root, the recent sessions in that workspace with their state, and the tail of the active
  session (secondary to the directory itself).
- The workspace is resolved on every request from the on-screen session, live first, then the
  persisted session catalog. A cold launch that renders the panel before the Session is open
  still lands on the already-selected workspace instead of showing `No workspace`.
- **Copyable prompt cards.** The action bar under a reply copies the whole message. Every
  fenced block renders as its own code card with a subtle header label (`Prompt` for
  `text`/`markdown`, the language otherwise) and an always-visible icon-only Copy control whose
  wording appears in the drawn tooltip and accessible label. Prompt cards also carry icon-only
  **Send to Worker** and **New session** controls, named the same way and described under
  [explicit prompt dispatch](#explicit-prompt-dispatch). The body wraps and scrolls, and Copy
  copies only that block. The system prompt also requires every implementation or handoff prompt
  to be wrapped in a single fenced block, with commentary outside the fence.
- **Clean Markdown.** Outside fenced blocks, headings, bold, italic, inline code, and bullet or
  numbered lists render as real styled elements instead of raw `#` and `*` markers. The system
  prompt also asks for short paragraphs, simple bullets and at most one section-label level,
  without em-dashes or en-dashes.
- **Send to left session** on every orchestrator reply dispatches it into the active
  left-sidebar session as a queued prompt through the shipped
  `ctx.remote.session.prompt` Remote. When the reply contains a fenced block (the drafted
  worker prompt), only that block is sent, so the worker gets a clean instruction; without a
  block the whole reply is sent. The Orchestrator drafts an instruction when you want changes
  executed, and answers directly when you ask about project state.

### Idea mode

- Multi-thread brainstorming that is not tied to any workspace, so an idea can start before a
  project folder exists. Idea threads never advertise or execute project tools.
- A collapsible list docked on the **right edge** of the panel, mirroring the left sidebar:
  an `IDEAS` header with **New idea**, a scrollable row list with hover and active states,
  inline rename (pencil) and delete. It collapses to a 40 px rail from the header toggle, and
  collapses automatically below 420 px so the transcript keeps a usable column at the right
  sidebar's 300 px minimum. The choice is remembered in `localStorage`.
- **Promote to workspace** opens a two-option menu:
  1. **Append to current workspace (`<name>`)**: summarizes the idea into a project brief and
     appends it to that workspace's Orchestrator thread, then switches to Workspace mode.
  2. **Create new project workspace…**: an inline form pre-filled with a slug derived from the
     idea title and the default projects folder (`~/Documents`). Confirming creates the folder,
     registers it as a Workspace, opens a session there, and moves the idea thread into that
     workspace's Orchestrator thread, history included.
     The parent must already exist, an existing target must be empty, and the target may not sit
     inside a registered workspace, so no user repository is touched.

### Right-pane state per workspace

DSH stores the right sidebar's tabs per Session, so a workspace the user opened the
Orchestrator in would otherwise come back closed in every other Session. The plugin keeps
`workspaceOpenState` in its own store (`{ "<workspace path>": boolean }`) and reconciles the
pane with it:

- Opening the tab in a workspace records `true`; an explicit close of the tab records `false`.
  Collapsing the column or switching Sessions records nothing, so it is never mistaken for a
  close.
- On a Session switch, the Host resolves the arriving Session's workspace and answers with the
  recorded state (anything unseen reads as `false`). The Client then opens the Orchestrator in
  that Session when the workspace is marked open, and closes it when it is not.
- Switching between Sessions of the same workspace therefore keeps the pane open; a workspace
  that was never opened stays closed until the user opens it.
- Workspace keys are canonical paths, so the same folder reached through a symlink resolves to
  one entry.

**Host API used.** DSH exposes no Host-side API for right-pane tabs: the pane lives entirely in
the browser. A plugin controls it from its Client half through the shipped services:
`ctx.sidebarRight.openTab(kind, options)` / `close(tabId)` / `hide(tabId)` / `active()` /
`isExpanded()` / `toggleExpanded()`, the observables `ctx.sidebarRight.mounted` (on-screen
Session) and `ctx.sidebarRight.openTabs` (`{ sessionId, tabId, kind, contentId }[]`), and
`ctx.sidebarRight.registerCloseHandler(kind, handler)`. It is the only hook that fires on an explicit
tab close or replacement, and deliberately not on collapse, Session switches, or plugin unload.
`ctx.layout.openRightbar(track, fullscreen)` / `closeRightbar()` exist too, but they act on the
whole column rather than one plugin's tab, so they are not used here.

### Context-aware handoff

Pushing a prompt into the worker session is routed by how full that session's context window
already is:

| Context | Route |
| --- | --- |
| below `contextThreshold` (default **70%**) | the prompt goes into the current session, keeping the codebase context the worker already loaded |
| at or above the threshold, or unmeasurable | a **new session is created in the same workspace** and the prompt goes there, so the worker starts clean |
| `newSession: true` / `newSession: false` | the caller's choice wins over the threshold |

The reading comes from the profile's `ctx.tokenMeter.contextPressure(session)`
(`pressureTokens / contextWindow`). `state.get` returns it as `sessionContext`
(`{ percent, pressureTokens, contextWindow }`, `percent: null` when it cannot be measured), as a
flat `contextPercent`, and with `contextThreshold`. The Workspace footer shows it as
`Demo project · 59% ctx`. The dispatch control carries the same number in its drawn tooltip, and
after a dispatch the status line says whether the prompt stayed
(`Sent to the current session (59% ctx)`) or moved to a fresh session with the previous context
percentage.

The dispatch response reports the decision: `{ routedTo: 'existing' | 'new', sessionId,
previousSessionId, contextPercent, threshold, reason }`. New sessions are created through
`ctx.sessionController.create({ workspaceId })` in the same workspace and prompted through
`ctx.sessionController.prompt`, so they appear in the left sidebar like any other session.

### Explicit prompt dispatch

The **Send to Worker** action on a fenced Prompt card is the approved path for a drafted prompt.
The first click only opens an inline confirmation naming the Session it will join. **Approve &
Send** posts it; **Cancel** closes the step without touching any Session. The **+** beside it is
**New session**, which asks the same question for a fresh context window. After the Host accepts
the prompt the card shows `Sent to <session title> ✓` and a **Send again** link, so a second click
cannot repeat the dispatch by accident.

`dispatch_prompt` accepts `{ workspaceId, promptText, target: 'active' | 'new' }`:

- `promptText` must be non-empty, and the named workspace must be the one the panel is showing
  (or a registered workspace when no on-screen Session resolves). A request for a different
  workspace is refused before any Session is touched.
- `target: 'active'` prefers the on-screen Session the Client reports. Without one it reads
  `ctx.sessionController.list({})`, whose summaries arrive ordered by activity, and takes the most
  recently used Session in that workspace; the durable workspace account is the last fallback.
- When the workspace has no active Session, or `target === 'new'`, the Host creates one with
  `ctx.sessionController.create({ workspaceId })` (or `{ cwd }` on a profile without a registry)
  and prompts the Session it returned.
- The prompt is queued with `ctx.sessionController.prompt` and the response is
  `{ ok: true, sessionId, sessionTitle, target, created }`.

### Attachments

The composer accepts any file, not only images:

- The `+` button at the left of the composer footer opens a multi-select picker; the same
  composer accepts **pasted** screenshots and files and **drag-and-drop**. Drop targets outline
  while a drag is over them. A usable file from any of those paths focuses the textarea at once
  and briefly highlights the composer. The highlight clears on the first keystroke, when the
  queue empties, or after about 1.6 seconds. Rejected empty or oversized files do not steal
  focus.
- Queued files and sent attachments use the same 48 px thumbnail chip: an image thumbnail, or an
  extension badge (`TXT`, `PDF`, `JSON`, …) for everything else. The file name and size appear in
  the drawn tooltip on hover and in the accessible label. Chips sit side by side in a wrapping
  row. Only chips in the composer dock carry a `×` remove control. Clicking an image thumbnail
  opens a lightbox with the file name and a close control; it closes on the backdrop, its close
  button, or Escape. Up to six files, four megabytes each. An image can be sent with no text. The
  dock clears when Send starts the turn, and a send that fails before acceptance puts the chips
  back and restores the draft.
- Every selected or pasted batch is read and base64-encoded before Send can fire. The file input
  is reset only after its reads finish, so a second large screenshot cannot lose its browser File
  handle mid-batch, and a send that races a pending read waits for the batch instead of submitting
  a partial payload. While a batch is reading, the composer shows `Preparing attachments…` and
  Send is disabled. A zero-byte file is refused by name and never queued as an empty data URL;
  the Host names the failing file if an empty payload still arrives.
- In the sent transcript the same thumbnail chips sit inside the user bubble above its text, so
  the screenshot and prompt read as one message. Sent chips have no remove control.
- Uploads are stored under `<DSH_HOME>/orchestrator/attachments/` with their name, media type,
  size, path and, for images, a `data:` URL for the chip. Nothing is written into a workspace.
- The model receives images as multimodal image blocks and text/code/log content inline (each
  file capped, and the turn's total capped, so one large log cannot swallow the window). Binary
  files reach it as metadata plus an absolute path.
- **Send to left session** appends the attachment paths to the dispatched prompt, so the worker
  can open every screenshot and document directly. Only files inside the plugin's attachment
  directory are forwarded.

### Turn controls

- **Retry** on the error banner re-runs the failed prompt in place: the user message is never
  duplicated, because the Host reuses the stored prompt.
- **Regenerate** on the latest answer re-runs it with the current model (useful right after
  switching models); the replaced answer is dropped from the transcript.
- **Project & session status** above the composer sends one read-only inspection prompt that
  checks git state, recent commits, structure and active sessions.
- **Long replies stay whole.** A turn requests a 16,384-token output budget (never below 8,192).
  A response cut by `max-tokens` or `length` is continued silently up to three times and stitched
  at the exact character, so the stored answer and the transcript show the complete sentence.
- A circular spinner in the transcript activity line stays visible under the streaming reply
  while a turn streams or executes tools. It shows the current tool label when one is available
  and `Working…` otherwise, and disappears as soon as the turn lands or Stop is pressed.

## Install

From a checkout of this repository:

```sh
dsh plugin add /absolute/path/to/dsh-plugin-orchestrator
```

From GitHub:

```sh
dsh plugin add github:<user>/dsh-plugin-orchestrator
```

Inside a running DSH session the same thing is available to the agent as
`plugin_manager` with `action: "install_bundle"` and the package directory as `target`.
Installation adds the bundle to the profile, inserts its Host row, and selects it. The tab
appears after the runtime picks the bundle up (immediately when HMR is enabled, otherwise after
the next start).

The plugin becomes **Plugins → Orchestrator** in the left sidebar's Plugins page. Open the
right sidebar and pick **Orchestrator** from the guide's tool list, or run the tab type from
any right-Sidebar pane.

## Where it appears

| Piece | Where |
| --- | --- |
| Tab type | `ctx.sidebarRightTabs` under the id `dsh-plugin-orchestrator`, kind `orchestrator` |
| Tab body | slot `sidebar.right.pane.tab`, keyed by that id |
| Tab chip | slot `sidebar.right.pane.tab.title`, same key |
| Guide entry | the right-Sidebar guide, order 30 |
| Host HTTP route | `POST /orchestrator` on the local listener |

## Inspection limits

A turn runs at most sixteen model rounds, plus up to three automatic preamble continuations and
three output-length continuations, and twenty-four tool calls. Each tool result reaches the
model truncated to 9,000 characters. `read` opens files up to 2 MB and returns 2,000 lines by
default (5,000 at most); `glob` returns 400 paths; `grep` returns 200 matches, scans files up
to 512 KB, and skips binary files.
A directory walk visits at most 40,000 entries and 14 levels. The Orchestrator can read the
workspace but cannot read outside it, and it never runs a shell.

## Data and model calls

- Threads live in `<DSH_HOME>/orchestrator/threads.v1.json` (`DSH_HOME` defaults to `~/.dsh`).
  Writes are atomic and serialized. Deleting that one file resets both modes without touching
  anything else; no workspace folder is ever written to.
- The panel's header state lives in `localStorage` under `dsh.orchestrator.ui.v1`.
- Every request goes through the profile's `ctx.llm` service with the provider and model you
  picked; the plugin never talks to a provider directly and never stores credentials.
- Inspection calls run through the profile's own `ctx.tools` registry, so a composition that
  disables `read`, `glob`, or `grep` simply offers fewer tools.
- Only the transcript of the thread you are viewing is sent, capped by
  `config.historyLimit` messages, plus the system prompt described above.
- The Host route is registered on the local DSH listener. It is not exposed through a remote
  authority, and the bundle enables none.

Turning the plugin off removes the tab type, the guide entry and the Host row; stored threads
stay on disk.

## Configuration

The bundle row in `cordis.patch.yml` accepts:

```yaml
- id: orchestrator
  name: dsh-plugin-orchestrator
  config:
    maxTokens: 16384     # output budget per orchestrator reply (floor 8192)
    historyLimit: 30     # transcript messages sent with a request
```

## Verify

```sh
npm run check
```

`npm run check` (also `npx dsh-plugin verify` once the package is installed) validates the
manifest, the bundle patch, locale resources, the detail document and its preview, the icon,
both JavaScript halves, the Host export contract, the Client module-loader contract, the
absence of literal colors, that the runtime artifact folders stay ignored, and that every
copy key the panel uses exists in the dictionary.
It exits non-zero on the first failing category and prints every check.

## Layout

```
package.json          manifest, exports, bundle patch and Client-half declaration
cordis.patch.yml      the Host row this bundle inserts
index.js              Host half: thread store, model bridge, /orchestrator route
client.js             Client half: tab type, tab body, tab title
locale/{en,zh}.json   Plugin Manager title, description and detail document
docs/DETAIL.md        single feature image for the bundle detail page
icon.svg              plugin icon
scripts/cli.mjs       the verify command
```

## Limitations

- The right sidebar's tabs are stored per session, so the panel opens once per session. It then
  always shows the thread of the workspace that session belongs to: switching between sessions of
  the same workspace keeps one thread, and opening the tab in a different workspace loads that
  workspace's thread. With no session selected the right sidebar has no surface, so the tab
  cannot render.
- The panel's tools are read-only. Applying a change is the worker session's job, which is what
  **Send to left session** is for.
- Idea-mode threads have no tools and no workspace root; switch to Workspace mode for a project
  to let the Orchestrator inspect it. **Promote to workspace** is the supported way to give an
  idea a project.
- Compaction and promotion make one extra model request each.
- An answer stopped with **Stop** keeps whatever text arrived and is marked *stopped* in the transcript.
- Threads are local to this machine and are not synchronized between devices.

## License

MIT. See [LICENSE](LICENSE).

## Support

If you truly find this plugin helpful in your workflow, feel free to support ongoing maintenance via [GitHub Sponsors](https://github.com/sponsors/onyekakaizer). Every bit helps keep the late-night builds going.
