/**
 * Browser half of the Orchestrator bundle.
 *
 * Registers one right-Sidebar tab type and draws the whole panel inside it:
 * the header (title, Workspace/Idea switch, model picker), the workspace badge,
 * the Idea-mode drawer, the transcript, and the composer.
 *
 * The panel needs a Host for the things the browser cannot do — calling the
 * configured model, storing threads, and reaching the worker Session — so it
 * talks to the bundle's own Host half over the private `/orchestrator` route.
 * An approved Prompt card and the reply action bar both dispatch through that
 * half, which resolves the worker Session with the session-controller service.
 *
 * Only `react` and the Client services below are loaded; no Harness Client
 * package is imported, so nothing here breaks when those packages change.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-orchestrator',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } = React

    /** This tab type's implementation id, also the key of its slot bodies. */
    const TAB_ID = 'dsh-plugin-orchestrator'
    /** The page kind `openTab` names. */
    const TAB_KIND = 'orchestrator'
    /** The Host route this panel calls. */
    const ROUTE = '/orchestrator'
    /** Locale namespace of the panel's copy. */
    const NS = 'orchestrator'
    /** Browser-local presentation state; threads live on the Host. */
    const UI_KEY = 'dsh.orchestrator.ui.v1'
    /** Largest attachment the composer accepts, matching the Host cap. */
    const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024
    /** Attachments allowed on one message. */
    const MAX_ATTACHMENTS = 6
    /** Cold-start attempts to resolve an already-open workspace. */
    const COLD_START_RETRIES = 2
    /** Backoff unit for those attempts, in milliseconds. */
    const COLD_START_RETRY_MS = 350
    /** Compact composer height, about two lines. */
    const COMPOSER_MIN_HEIGHT = 48
    /** Tallest the composer grows before it scrolls internally. */
    const COMPOSER_MAX_HEIGHT = 180
    /** Distance from the transcript bottom that counts as scrolled away. */
    const JUMP_THRESHOLD = 48
    /** Widest a drawn tooltip can grow before it wraps. */
    const TOOLTIP_MAX_WIDTH = 240
    /** Locale keys for adapter-owned effort ids, with a fallback to the adapter name. */
    const EFFORT_LABEL_KEYS = {
      off: 'effort.off',
      minimal: 'effort.minimal',
      low: 'effort.low',
      medium: 'effort.medium',
      high: 'effort.high',
      xhigh: 'effort.xhigh',
      max: 'effort.max',
    }

    /* ------------------------------------------------------------ copy -- */

    const EN = {
      'tab.title': 'Orchestrator',
      'tab.description': 'Project thread for this workspace',
      'mode.workspace': 'Workspace',
      'mode.idea': 'Idea',
      'header.model': 'Select model',
      'header.pickModel': 'Pick a model to start',
      'effort.label': 'Reasoning effort',
      'effort.default': 'Default',
      'effort.off': 'Off',
      'effort.minimal': 'Minimal',
      'effort.low': 'Low',
      'effort.medium': 'Medium',
      'effort.high': 'High',
      'effort.xhigh': 'Extra high',
      'effort.max': 'Max',
      'header.noModels': 'No models configured',
      'header.workspaceBadge': 'Workspace',
      'header.noWorkspace': 'No workspace',
      'action.compact': 'Compact thread',
      'action.compactBusy': 'Compacting…',
      'action.confirmCompact': 'Compact',
      'confirm.compact': 'Replace this thread and its archive with a summary? The transcript is removed.',
      'note.compacted': 'Thread compacted. Its summary stays at the top.',
      'error.retry': 'Retry',
      'error.http': 'The orchestrator service did not answer. Retry after the plugin restarts.',
      'action.stopped': 'stopped',
      'status.working': 'Working…',
      'status.inspecting': 'Inspecting the project…',
      'action.onboard': 'Brief me on this project',
      'empty.onboard': 'A fresh workspace thread starts with a grounded project briefing.',
      'action.regenerate': 'Regenerate',
      'action.more': 'More actions',
      'action.clear': 'Clear thread',
      'action.clearing': 'Clearing…',
      'confirm.clear': 'Delete every message in this thread? Workspaces and the pane state are untouched.',
      'clear.hint': 'Remove every message in this thread',
      'note.cleared': 'Thread cleared.',
      'compact.hint': 'Summarize and reset this thread',
      'footer.idea': 'Brainstorming',
      'footer.context': '{percent}% ctx',
      'note.dispatched': 'Sent to the current session ({percent}% ctx).',
      'note.dispatchedPlain': 'Sent to the current session.',
      'note.dispatchedNew': 'Started a fresh session in this workspace — the previous one was {percent}% full.',
      'note.dispatchedNewPlain': 'Started a fresh session in this workspace.',
      'action.dispatchHintCtx': 'Sends the drafted prompt. Current session context is {percent}% full.',
      'action.attach': 'Attach files or images',
      'attach.remove': 'Remove attachment',
      'attach.tooLarge': '{name} is larger than 4 MB and was skipped.',
      'attach.tooMany': 'At most 6 attachments per message.',
      'attach.unreadable': '{name} could not be read.',
      'attach.empty': '"{name}" is empty and was skipped.',
      'attach.preparing': 'Preparing attachments…',
      'attach.preparingShort': 'Preparing…',
      'attach.preview': 'Preview image',
      'attach.closePreview': 'Close preview',
      'action.regenerateBusy': 'Regenerating…',
      'rail.title': 'Ideas',
      'rail.show': 'Show ideas',
      'rail.hide': 'Hide ideas',
      'rail.narrow': 'Widen the panel to show ideas',
      'rail.empty': 'No ideas yet',
      'rail.new': 'New idea',
      'promote.append': 'Append to current workspace',
      'promote.appendHint': 'Adds the summary to this workspace thread',
      'promote.create': 'Create new project workspace…',
      'promote.createHint': 'New folder, registered in the left sidebar',
      'promote.noWorkspace': 'No workspace is open',
      'project.parent': 'Parent folder',
      'project.name': 'Folder name',
      'project.target': 'Will create',
      'project.create': 'Create workspace',
      'project.creating': 'Creating…',
      'project.cancel': 'Cancel',
      'note.workspaceCreated': 'Workspace created and opened. Its Orchestrator thread already holds this idea.',
      'quick.status': 'Project & session status',
      'quick.statusPrompt': 'Give me a one-screen status report for this project. Check git status and the last few commits, list the top-level structure and the key entry points, and mention which sessions are active in this workspace right now. Use your inspection tools, then finish with the single most useful next step.',
      'action.drawer': 'Show idea threads',
      'action.drawerHide': 'Hide idea threads',
      'action.promote': 'Promote to workspace',
      'action.promoteBusy': 'Promoting…',
      'action.newIdea': 'New idea',
      'action.rename': 'Rename',
      'action.delete': 'Delete',
      'action.confirmDelete': 'Delete',
      'action.cancel': 'Cancel',
      'action.send': 'Send',
      'action.stop': 'Stop',
      'action.copy': 'Copy',
      'action.copyCode': 'Copy code',
      'action.jumpToLatest': 'Jump to latest',
      'code.block': 'Code block',
      'code.prompt': 'Prompt',
      'action.dispatchHint': 'Sends the drafted prompt block, or the whole reply when there is none',
      'action.copied': 'Copied!',
      'action.dispatch': 'Send to left session',
      'action.dispatchBusy': 'Sending…',
      'action.dispatchDone': 'Sent',
      'send.worker': 'Send to Worker',
      'send.workerHint': 'Send this prompt to the active worker session',
      'send.newSession': 'New session',
      'send.newSessionHint': 'Send this prompt to a new session in this workspace',
      'send.confirmActive': 'Send to "{title}"?',
      'send.confirmNew': 'Send to a new session in this workspace?',
      'send.approve': 'Approve & Send',
      'send.sending': 'Sending…',
      'send.sent': 'Sent to {title} ✓',
      'send.again': 'Send again',
      'send.activeFallback': 'the active session',
      'note.sentPrompt': 'Sent to {title}.',
      'error.noWorkspace': 'No workspace is open to receive the prompt.',
      'placeholder.workspace': 'Ask for a plan, a review, or the next instruction to hand to the worker session…',
      'placeholder.idea': 'Think out loud: a new project, a feature, a cross-project idea…',
      'empty.workspace': 'This thread follows the workspace opened in the left sidebar. One thread per workspace, across every worker session you create, switch, or delete.',
      'empty.idea': 'Brainstorm freely. Idea threads are not tied to a workspace; promote the finished idea into the workspace thread when it is ready.',
      'empty.drawer': 'No idea threads yet.',
      'summary.title': 'Carry-over summary',
      'summary.show': 'Show',
      'summary.hide': 'Hide',
      'error.prefix': 'Orchestrator error',
      'error.session': 'The active session cannot receive a prompt right now.',
      'note.dispatched': 'Sent to the active worker session.',
      'note.promoted': 'Promoted into the workspace thread.',
    }

    const ZH = {
      'tab.title': 'Orchestrator',
      'tab.description': '本工作区的项目线程',
      'mode.workspace': '工作区',
      'mode.idea': '想法',
      'header.model': '选择模型',
      'header.pickModel': '先选择一个模型',
      'effort.label': '推理强度',
      'effort.default': '默认',
      'effort.off': '关闭',
      'effort.minimal': '最少',
      'effort.low': '低',
      'effort.medium': '中',
      'effort.high': '高',
      'effort.xhigh': '极高',
      'effort.max': '最高',
      'header.noModels': '未配置模型',
      'header.workspaceBadge': '工作区',
      'header.noWorkspace': '无工作区',
      'action.compact': '压缩线程',
      'action.compactBusy': '压缩中…',
      'action.confirmCompact': '压缩',
      'confirm.compact': '用摘要替换本线程及其归档？对话记录将被移除。',
      'note.compacted': '线程已压缩，摘要保留在顶部。',
      'error.retry': '重试',
      'error.http': 'Orchestrator 服务没有响应，请稍后重试。',
      'action.stopped': '已停止',
      'status.working': '处理中…',
      'status.inspecting': '正在检查项目…',
      'action.onboard': '介绍一下这个项目',
      'empty.onboard': '新的工作区线程会先给出一份有依据的项目简介。',
      'action.regenerate': '重新生成',
      'action.more': '更多操作',
      'action.clear': '清空线程',
      'action.clearing': '清空中…',
      'confirm.clear': '删除该线程的全部消息？工作区与面板状态不会受影响。',
      'clear.hint': '移除该线程的全部消息',
      'note.cleared': '线程已清空。',
      'compact.hint': '总结并重置此线程',
      'footer.idea': '头脑风暴',
      'footer.context': '上下文 {percent}%',
      'note.dispatched': '已发送到当前会话（上下文 {percent}%）。',
      'note.dispatchedPlain': '已发送到当前会话。',
      'note.dispatchedNew': '已在本工作区开启新会话 —— 原会话上下文已达 {percent}%。',
      'note.dispatchedNewPlain': '已在本工作区开启新会话。',
      'action.dispatchHintCtx': '发送草拟提示词。当前会话上下文已使用 {percent}%。',
      'action.attach': '附加文件或图片',
      'attach.remove': '移除附件',
      'attach.tooLarge': '{name} 超过 4 MB，已跳过。',
      'attach.tooMany': '每条消息最多 6 个附件。',
      'attach.unreadable': '无法读取 {name}。',
      'attach.empty': '“{name}”是空文件，已跳过。',
      'attach.preparing': '正在准备附件…',
      'attach.preparingShort': '准备中…',
      'attach.preview': '预览图片',
      'attach.closePreview': '关闭预览',
      'action.regenerateBusy': '重新生成中…',
      'rail.title': '想法',
      'rail.show': '显示想法',
      'rail.hide': '隐藏想法',
      'rail.narrow': '拉宽面板后可显示想法',
      'rail.empty': '还没有想法',
      'rail.new': '新想法',
      'promote.append': '追加到当前工作区',
      'promote.appendHint': '把摘要加入本工作区的工作区线程',
      'promote.create': '创建新项目工作区…',
      'promote.createHint': '新建文件夹并注册到左侧边栏',
      'promote.noWorkspace': '当前没有打开的工作区',
      'project.parent': '上级目录',
      'project.name': '文件夹名',
      'project.target': '将创建',
      'project.create': '创建工作区',
      'project.creating': '创建中…',
      'project.cancel': '取消',
      'note.workspaceCreated': '工作区已创建并打开，其 Orchestrator 线程已包含这个想法。',
      'quick.status': '项目与会话状态',
      'quick.statusPrompt': '请给出一屏式项目状态报告：检查 git 状态与最近提交，列出顶层结构与关键入口，并说明当前工作区有哪些会话活跃。请使用你的只读检查工具，最后给出最有价值的下一步。',
      'action.drawer': '显示想法列表',
      'action.drawerHide': '隐藏想法列表',
      'action.promote': '提升为工作区',
      'action.promoteBusy': '提升中…',
      'action.newIdea': '新想法',
      'action.rename': '重命名',
      'action.delete': '删除',
      'action.confirmDelete': '确认删除',
      'action.cancel': '取消',
      'action.send': '发送',
      'action.stop': '停止',
      'action.copy': '复制',
      'action.copyCode': '复制代码',
      'action.jumpToLatest': '跳到最新',
      'code.block': '代码块',
      'code.prompt': '提示词',
      'action.dispatchHint': '优先发送代码块中的草拟提示词，没有代码块时发送整条回复',
      'action.copied': '已复制！',
      'action.dispatch': '发送到左侧会话',
      'action.dispatchBusy': '发送中…',
      'action.dispatchDone': '已发送',
      'send.worker': '发送到工作会话',
      'send.workerHint': '把这段提示词发送到当前工作会话',
      'send.newSession': '新建会话',
      'send.newSessionHint': '在本工作区新建会话并发送这段提示词',
      'send.confirmActive': '发送到“{title}”？',
      'send.confirmNew': '在本工作区新建会话并发送？',
      'send.approve': '确认并发送',
      'send.sending': '发送中…',
      'send.sent': '已发送到 {title} ✓',
      'send.again': '再次发送',
      'send.activeFallback': '当前会话',
      'note.sentPrompt': '已发送到 {title}。',
      'error.noWorkspace': '当前没有打开的工作区，无法发送。',
      'placeholder.workspace': '请给出一份计划、一次评审，或可直接交给工作会话的下一步指令…',
      'placeholder.idea': '随意展开：新项目、新功能、跨项目想法…',
      'empty.workspace': '此线程跟随左侧边栏中打开的工作区。一个工作区一条线程，无论你新建、切换或删除多少个工作会话。',
      'empty.idea': '自由头脑风暴。想法线程不与工作区绑定；想法成熟后可提升到工作区线程。',
      'empty.drawer': '还没有想法线程。',
      'summary.title': '承接摘要',
      'summary.show': '展开',
      'summary.hide': '收起',
      'error.prefix': 'Orchestrator 错误',
      'error.session': '当前会话暂时无法接收输入。',
      'note.dispatched': '已发送到当前工作会话。',
      'note.promoted': '已提升到工作区线程。',
    }

    /* ----------------------------------------------------------- style -- */

    const CSS = `
.orch-root { box-sizing:border-box; display:flex; flex-direction:column; min-height:0; height:100%; padding-top:12px; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); font-size:var(--dsh-content-font-size-secondary, 13px); line-height:1.5; }
.orch-root * { box-sizing:border-box; }
.orch-seg { display:flex; gap:2px; padding:2px; border-radius:999px; background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l1); flex:0 0 auto; }
.orch-seg-btn { appearance:none; border:1px solid transparent; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:12px; line-height:1; padding:4px 10px; border-radius:999px; cursor:pointer; }
.orch-seg-btn:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-seg-btn[data-active="true"] { background:var(--dsw-alias-bg-layer-1); border-color:var(--dsw-alias-border-l2); color:var(--dsw-alias-label-primary); font-weight:600; }
.orch-spacer { flex:1 1 auto; }
.orch-icon-btn { appearance:none; border:1px solid transparent; background:transparent; color:var(--dsw-alias-menu-icon); width:28px; height:28px; border-radius:8px; display:inline-flex; align-items:center; justify-content:center; cursor:pointer; padding:0; flex:0 0 auto; }
.orch-icon-btn:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-icon-btn[data-active="true"] { background:var(--dsw-alias-interactive-bg-active); color:var(--dsw-alias-label-primary); }
.orch-icon-btn[data-tone="danger"] { color:var(--dsw-alias-state-error-primary); }
.orch-btn { appearance:none; font:inherit; font-size:11px; line-height:1; padding:5px 9px; border-radius:8px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); cursor:pointer; white-space:nowrap; }
.orch-btn:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-btn:disabled { opacity:.55; cursor:default; }
.orch-btn[data-tone="accent"] { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); background:transparent; }
.orch-btn[data-tone="accent"]:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover-accent); }
.orch-btn[data-tone="danger"] { border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); background:transparent; }
.orch-model-anchor { position:relative; display:inline-flex; align-items:center; flex:0 0 auto; min-width:0; }
.orch-model-trigger { appearance:none; display:inline-flex; align-items:center; gap:4px; max-width:150px; min-width:0; font:inherit; font-size:11px; line-height:1; padding:5px 7px; border-radius:8px; border:1px solid transparent; background:transparent; color:var(--dsw-alias-label-secondary); cursor:pointer; }
.orch-model-trigger:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-model-trigger:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.orch-model-trigger:disabled { opacity:.55; cursor:default; }
.orch-model-trigger svg { flex:0 0 auto; color:var(--dsw-alias-menu-icon); }
.orch-model-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.orch-model-menu { position:absolute; right:0; bottom:calc(100% + 6px); z-index:40; min-width:210px; max-width:min(280px, 90vw); max-height:260px; overflow-y:auto; display:flex; flex-direction:column; gap:1px; padding:4px; border-radius:10px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-overlay); }
.orch-model-group { padding:4px 8px 2px; font-size:10px; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:var(--dsw-alias-label-tertiary); }
.orch-model-row { display:flex; align-items:center; gap:6px; width:100%; min-width:0; text-align:left; padding:5px 8px; border-radius:8px; border:1px solid transparent; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; font-size:12px; line-height:1.3; cursor:pointer; }
.orch-model-row:hover { background:var(--dsw-alias-interactive-bg-hover); }
.orch-effort { display:flex; flex-direction:column; gap:4px; margin-top:2px; padding:4px 0 0; border-top:1px solid var(--dsw-alias-border-l1); }
.orch-effort-options { display:flex; flex-wrap:wrap; gap:4px; padding:0 8px 4px; }
.orch-effort-option { appearance:none; font:inherit; font-size:11px; line-height:1; padding:4px 8px; border-radius:999px; border:1px solid var(--dsw-alias-border-l1); background:transparent; color:var(--dsw-alias-label-secondary); cursor:pointer; }
.orch-effort-option:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-effort-option[data-active="true"] { background:var(--dsw-alias-interactive-bg-active); border-color:var(--dsw-alias-border-l2); color:var(--dsw-alias-label-primary); font-weight:600; }
.orch-effort-option:disabled { opacity:.55; cursor:default; }
.orch-effort-option:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.orch-model-row[data-active="true"] { background:var(--dsw-alias-interactive-bg-active); }
.orch-model-row:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.orch-model-check { flex:0 0 auto; display:inline-flex; align-items:center; justify-content:center; width:12px; color:var(--dsw-alias-brand-primary); }
.orch-model-name { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.orch-main { display:flex; flex-direction:column; flex:1 1 auto; min-width:0; min-height:0; }
.orch-transcript { position:relative; display:flex; flex-direction:column; flex:1 1 auto; min-height:0; }
.orch-split { display:flex; flex-direction:row; flex:1 1 auto; min-width:0; min-height:0; padding-top:0; border-top:1px solid var(--dsw-alias-border-l1); }
.orch-rail { flex:0 0 200px; width:200px; display:flex; flex-direction:column; min-height:0; border-left:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); }
.orch-rail[data-collapsed="true"] { flex:0 0 40px; width:40px; }
.orch-rail-head { flex:0 0 auto; display:flex; align-items:center; gap:2px; padding:0 5px 5px 9px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.orch-rail[data-collapsed="true"] .orch-rail-head { flex-direction:column; align-items:center; gap:4px; padding:0 0 5px; }
.orch-rail-title { flex:1 1 auto; font-size:10px; font-weight:600; letter-spacing:.08em; text-transform:uppercase; color:var(--dsw-alias-label-tertiary); overflow:hidden; white-space:nowrap; }
.orch-rail-list { flex:1 1 auto; min-height:0; overflow-y:auto; padding:4px; display:flex; flex-direction:column; gap:2px; }
.orch-rail-row { display:flex; align-items:center; gap:2px; min-height:32px; padding:0 4px 0 8px; border-radius:8px; cursor:pointer; border:1px solid transparent; color:var(--dsw-alias-label-secondary); }
.orch-rail-row:hover { background:var(--dsw-alias-interactive-bg-hover); }
.orch-rail-row[data-active="true"] { background:var(--dsw-alias-interactive-bg-active); color:var(--dsw-alias-label-primary); }
.orch-rail-row-title { flex:1 1 auto; min-width:0; font:inherit; font-size:12px; text-align:left; background:transparent; border:0; padding:0; color:inherit; cursor:pointer; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.orch-rail-row-actions { display:flex; gap:0; flex:0 0 auto; opacity:0; transition:opacity .12s ease; }
.orch-rail-row:hover .orch-rail-row-actions, .orch-rail-row:focus-within .orch-rail-row-actions, .orch-rail-row[data-confirm="true"] .orch-rail-row-actions { opacity:1; }
@media (hover: none), (pointer: coarse) { .orch-rail-row-actions { opacity:1; } }
@media (prefers-reduced-motion: reduce) { .orch-rail-row-actions { transition:none; } }
.orch-rail-empty { padding:8px 9px; font-size:11px; color:var(--dsw-alias-label-tertiary); }
.orch-rail-vertical { writing-mode:vertical-rl; font-size:10px; font-weight:600; letter-spacing:.14em; text-transform:uppercase; color:var(--dsw-alias-label-tertiary); }
.orch-rail-open { display:flex; flex-direction:column; align-items:center; gap:4px; padding:2px 0; }
.orch-rail-foot { flex:0 0 auto; padding:4px; border-top:1px solid var(--dsw-alias-border-l1); }
.orch-rail-foot[data-collapsed="true"] { display:flex; justify-content:center; }
.orch-rail .orch-icon-btn { width:24px; height:24px; border-radius:6px; }
.orch-thread { flex:1 1 auto; min-height:0; overflow-y:auto; overflow-x:hidden; padding:0 0 4px; scrollbar-color:var(--dsw-alias-scrollbar-bg-l1) transparent; }
.orch-jump { position:absolute; right:16px; bottom:14px; z-index:5; display:inline-flex; align-items:center; justify-content:center; width:32px; height:32px; padding:0; border-radius:50%; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); cursor:pointer; box-shadow:0 2px 8px var(--dsw-alias-bg-overlay); }
.orch-jump:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-jump:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
.orch-tooltip { position:fixed; z-index:60; transform:translate(-50%,-100%); max-width:min(240px, calc(100vw - 16px)); padding:4px 8px; border-radius:6px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font-size:11px; line-height:1.3; text-align:center; overflow-wrap:anywhere; pointer-events:none; box-shadow:0 2px 8px var(--dsw-alias-bg-overlay); transition:opacity .12s ease; }
@media (prefers-reduced-motion: reduce) { .orch-tooltip { transition:none; } }
.orch-msg { display:flex; flex-direction:column; gap:5px; padding:6px 28px; }
.orch-msg[data-role="user"] { align-items:flex-end; }
.orch-msg[data-role="assistant"] { align-items:flex-start; }
.orch-bubble { min-width:0; padding:9px 12px; border-radius:14px; white-space:pre-wrap; overflow-wrap:anywhere; font-size:var(--dsh-content-font-size, 14px); line-height:1.5; }
.orch-msg[data-role="user"] .orch-bubble { align-self:flex-end; margin-left:auto; max-width:82%; background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l1); border-bottom-right-radius:5px; }
.orch-msg[data-role="assistant"] .orch-bubble { align-self:stretch; max-width:860px; margin:0 auto; padding:0; background:transparent; }
.orch-bubble-attach { display:flex; flex-wrap:wrap; align-items:flex-start; gap:6px; margin:0 0 8px; }
.orch-bubble-body { display:block; }
.orch-text { display:block; }
.orch-md { display:block; }
.orch-md > * + * { margin-top:8px; }
.orch-md-p { margin:0; }
.orch-md-heading { margin:0; font-weight:600; line-height:1.3; color:var(--dsw-alias-label-primary); }
.orch-md-heading[data-level="1"] { font-size:16px; }
.orch-md-heading[data-level="2"] { font-size:15px; }
.orch-md-heading[data-level="3"] { font-size:14px; }
.orch-md-heading[data-level="4"] { font-size:13px; }
.orch-md-list { margin:0; padding-left:20px; }
.orch-md-list > li { margin:2px 0; }
.orch-md-list > li::marker { color:var(--dsw-alias-label-tertiary); }
.orch-md-code { padding:1px 4px; border-radius:4px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-markdown-code-block); font-family:var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size:var(--dsh-code-font-size, 11px); }
.orch-code + .orch-md { margin-top:8px; }
.orch-code { margin:8px 0 0; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; overflow:hidden; background:var(--dsw-alias-markdown-code-block); }
.orch-code:first-child { margin-top:0; }
.orch-code-head { display:flex; align-items:center; gap:8px; padding:4px 6px 4px 10px; border-bottom:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); }
.orch-code-lang { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-family:var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size:10px; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:var(--dsw-alias-label-tertiary); }
.orch-code-copy { appearance:none; flex:0 0 auto; display:inline-flex; align-items:center; padding:3px 7px; border-radius:6px; border:1px solid transparent; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:10px; line-height:1; cursor:pointer; transition:background .12s ease, color .12s ease; }
.orch-code-copy:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-code-copy:active { background:var(--dsw-alias-interactive-bg-active); }
.orch-code-copy:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.orch-code-copy[data-state="done"] { color:var(--dsw-alias-state-success-primary); }
.orch-code-actions { flex:0 0 auto; display:inline-flex; align-items:center; gap:2px; }
.orch-code-send { appearance:none; flex:0 0 auto; display:inline-flex; align-items:center; gap:4px; padding:3px 7px; border-radius:6px; border:1px solid transparent; background:transparent; color:var(--dsw-alias-brand-primary); font:inherit; font-size:10px; line-height:1; cursor:pointer; transition:background .12s ease, opacity .12s ease; }
.orch-code-send:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
.orch-code-send:active:not(:disabled) { background:var(--dsw-alias-interactive-bg-active); }
.orch-code-send:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.orch-code-send:disabled { opacity:.55; cursor:default; }
.orch-code-send--icon { padding:3px 5px; color:var(--dsw-alias-label-secondary); }
.orch-code-sent { flex:0 0 auto; display:inline-flex; align-items:center; gap:6px; font-size:10px; line-height:1; color:var(--dsw-alias-state-success-primary); }
.orch-code-confirm { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:6px 8px; border-bottom:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); font-size:11px; color:var(--dsw-alias-label-secondary); }
.orch-code-confirm-text { flex:1 1 150px; min-width:0; overflow-wrap:anywhere; }
.orch-code pre { margin:0; padding:10px 12px; max-width:100%; max-height:360px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-word; background:transparent; border:0; font-family:var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size:var(--dsh-code-font-size, 11px); line-height:1.55; }
.orch-code pre code { font:inherit; color:inherit; background:transparent; padding:0; }
body[data-ds-dark-theme] .orch-code { border-color:var(--dsw-alias-border-l2-darkmode-thin); }
body[data-ds-dark-theme] .orch-code-head { border-bottom-color:var(--dsw-alias-border-l2-darkmode-thin); }
body[data-ds-dark-theme] .orch-code-confirm { border-bottom-color:var(--dsw-alias-border-l2-darkmode-thin); }
@media (prefers-reduced-motion: reduce) { .orch-code-copy { transition:none; } }
@media (prefers-reduced-motion: reduce) { .orch-code-send { transition:none; } }
.orch-bubble[data-streaming="true"]::after { content:''; display:inline-block; width:6px; height:13px; margin-left:2px; vertical-align:-2px; background:var(--dsw-alias-brand-primary); animation:orch-blink 1s steps(2,start) infinite; }
@keyframes orch-blink { 0%,50% { opacity:1 } 50.01%,100% { opacity:0 } }
@media (prefers-reduced-motion: reduce) { .orch-bubble[data-streaming="true"]::after { animation:none } }
.orch-meta { display:flex; align-items:center; flex-wrap:wrap; gap:4px; padding:0 2px; font-size:11px; color:var(--dsw-alias-label-tertiary); }
@media (hover: hover) and (pointer: fine) {
  .orch-meta { opacity:0; transition:opacity .12s ease; }
  .orch-msg:hover .orch-meta, .orch-msg:focus-within .orch-meta { opacity:1; }
}
@media (prefers-reduced-motion: reduce) { .orch-meta { transition:none } }
.orch-meta-model { font-size:10px; color:var(--dsw-alias-label-tertiary); }
.orch-action { appearance:none; display:inline-flex; align-items:center; justify-content:center; width:24px; height:24px; padding:0; border:1px solid transparent; border-radius:6px; background:transparent; color:var(--dsw-alias-label-tertiary); cursor:pointer; transition:background .12s ease, color .12s ease; }
.orch-action:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-action:active:not(:disabled) { background:var(--dsw-alias-interactive-bg-active); color:var(--dsw-alias-label-primary); }
.orch-action:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.orch-action:disabled { opacity:.55; cursor:default; }
.orch-action[data-state="done"] { color:var(--dsw-alias-state-success-primary); }
.orch-action[data-state="done"]:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-state-success-primary); }
.orch-activity { display:flex; align-items:center; gap:6px; padding:2px 14px 0; font-size:11px; color:var(--dsw-alias-label-tertiary); }
.orch-lightbox { position:fixed; inset:0; z-index:200; display:flex; align-items:center; justify-content:center; padding:16px; background:var(--dsw-alias-bg-overlay); }
.orch-lightbox-panel { display:flex; flex-direction:column; gap:8px; max-width:100%; max-height:100%; min-width:0; padding:8px; border-radius:12px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); }
.orch-lightbox-head { display:flex; align-items:center; gap:8px; min-width:0; }
.orch-lightbox-name { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; color:var(--dsw-alias-label-secondary); }
.orch-lightbox-close { flex:0 0 auto; }
.orch-lightbox-image { display:block; max-width:calc(100vw - 64px); max-height:calc(100vh - 120px); width:auto; height:auto; object-fit:contain; border-radius:8px; }
.orch-spinner { flex:0 0 auto; width:14px; height:14px; border-radius:50%; border:2px solid var(--dsw-alias-border-l2); border-top-color:var(--dsw-alias-brand-primary); animation:orch-spin .7s linear infinite; }
.orch-spinner--sm { width:10px; height:10px; border-width:1.5px; }
@keyframes orch-spin { to { transform:rotate(360deg) } }
@media (prefers-reduced-motion: reduce) { .orch-spinner { animation-duration:1.6s; } }
.orch-link { appearance:none; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:10px; padding:0; cursor:pointer; text-decoration:underline; text-underline-offset:2px; }
.orch-link:hover { color:var(--dsw-alias-brand-primary); }
.orch-link:disabled { color:var(--dsw-alias-label-tertiary); cursor:default; text-decoration:none; }
.orch-stopped { color:var(--dsw-alias-state-warn-primary); }
.orch-summary { margin:8px 12px; padding:8px 10px; border:1px dashed var(--dsw-alias-border-l2); border-radius:10px; background:var(--dsw-alias-bg-layer-2); }
.orch-summary-head { display:flex; align-items:center; gap:6px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.orch-summary-body { margin-top:6px; font-size:12px; color:var(--dsw-alias-label-secondary); white-space:pre-wrap; overflow-wrap:anywhere; }
.orch-empty { display:flex; flex-direction:column; align-items:center; gap:12px; padding:24px 18px; color:var(--dsw-alias-label-tertiary); font-size:12px; text-align:center; }
.orch-status { flex:0 0 auto; display:flex; flex-direction:column; gap:6px; }
.orch-status:empty { display:none; }
.orch-error { display:flex; align-items:flex-start; gap:8px; padding:7px 10px; border-radius:9px; border:1px solid var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); background:var(--dsw-alias-bg-layer-1); font-size:12px; }
.orch-error-text { flex:1 1 auto; min-width:0; overflow-wrap:anywhere; }
.orch-note { padding:6px 10px; border-radius:9px; border:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-layer-2); font-size:11px; }
.orch-confirm { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:7px 10px; border-radius:9px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-2); font-size:11px; color:var(--dsw-alias-label-secondary); }
.orch-confirm-text { flex:1 1 140px; min-width:0; }
.orch-menu-anchor { position:relative; display:inline-flex; flex:0 0 auto; }
.orch-menu { position:absolute; right:0; bottom:calc(100% + 6px); z-index:20; min-width:230px; max-width:min(300px, 90vw); display:flex; flex-direction:column; gap:2px; padding:4px; border-radius:10px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-overlay); }
.orch-menu-row { display:flex; flex-direction:column; align-items:flex-start; gap:2px; text-align:left; width:100%; padding:6px 8px; border-radius:8px; border:1px solid transparent; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; cursor:pointer; }
.orch-menu-row:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
.orch-menu-row:disabled { color:var(--dsw-alias-label-tertiary); cursor:default; }
.orch-menu-row strong { font-size:12px; font-weight:600; }
.orch-menu-row span { font-size:11px; color:var(--dsw-alias-label-tertiary); }
.orch-project { display:flex; flex-direction:column; gap:6px; padding:8px 10px; border-radius:10px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-2); font-size:11px; color:var(--dsw-alias-label-secondary); }
.orch-project-row { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
.orch-project-label { flex:0 0 auto; min-width:74px; font-size:11px; color:var(--dsw-alias-label-tertiary); }
.orch-project input { flex:1 1 120px; min-width:0; font:inherit; font-size:12px; padding:4px 7px; border-radius:6px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); }
.orch-project input:focus { outline:none; border-color:var(--dsw-alias-brand-primary); }
.orch-project-target { font-family:var(--dsh-font-family-code, ui-monospace, monospace); font-size:11px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.orch-chip { appearance:none; display:inline-flex; align-items:center; gap:5px; font:inherit; font-size:11px; line-height:1; padding:5px 10px; border-radius:999px; cursor:pointer; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); }
.orch-chip:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); border-color:var(--dsw-alias-border-l2); color:var(--dsw-alias-label-primary); }
.orch-chip:active:not(:disabled) { background:var(--dsw-alias-interactive-bg-active); }
.orch-chip:disabled { opacity:.55; cursor:default; }
.orch-attach { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:0 0 6px; }
.orch-attach-preparing { display:flex; align-items:center; gap:6px; padding:2px 0 6px; font-size:11px; color:var(--dsw-alias-label-tertiary); }
.orch-attach-chip { position:relative; flex:0 0 auto; display:inline-flex; align-items:center; width:48px; height:48px; padding:0; gap:0; border:0; border-radius:8px; background:transparent; }
.orch-attach-thumb { flex:0 0 auto; width:48px; height:48px; object-fit:cover; border-radius:6px; background:var(--dsw-alias-bg-layer-1); }
.orch-attach-thumb-button { flex:0 0 auto; display:inline-flex; padding:0; border:0; border-radius:6px; background:transparent; cursor:zoom-in; }
.orch-attach-thumb-button:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.orch-attach-badge { flex:0 0 auto; display:inline-flex; align-items:center; justify-content:center; width:48px; height:48px; border-radius:6px; background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); font-size:10px; font-weight:600; letter-spacing:.04em; }
.orch-attach-remove { position:absolute; top:3px; right:3px; width:18px; height:18px; display:inline-flex; align-items:center; justify-content:center; padding:0; border:0; border-radius:50%; background:var(--dsw-alias-bg-overlay); color:var(--dsw-alias-label-secondary); cursor:pointer; }
.orch-attach-remove:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-attach-open { flex:0 0 auto; }
.orch-composer[data-dragging="true"] { outline:1px dashed var(--dsw-alias-brand-primary); outline-offset:-4px; border-radius:10px; }
.orch-composer { flex:0 0 auto; padding:8px 12px 10px; border-top:1px solid var(--dsw-alias-border-l1); display:flex; flex-direction:column; gap:6px; }
.orch-composer[data-attention="true"] { box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary); animation:orch-attention 1.6s ease-out; }
@keyframes orch-attention { 0% { box-shadow:inset 0 0 0 2px var(--dsw-alias-brand-primary); } 100% { box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary); } }
@media (prefers-reduced-motion: reduce) { .orch-composer[data-attention="true"] { animation:none; } }
.orch-util { display:flex; align-items:center; flex-wrap:wrap; row-gap:6px; gap:6px; min-width:0; }
.orch-util-left { display:flex; align-items:center; flex-wrap:wrap; gap:6px; min-width:0; flex:1 1 auto; }
.orch-util-right { display:flex; align-items:center; gap:4px; flex:0 0 auto; margin-left:auto; }
.orch-foot { display:flex; align-items:center; gap:8px; min-width:0; }
.orch-foot-context { display:inline-flex; align-items:center; gap:6px; min-width:0; flex:1 1 auto; font-size:11px; color:var(--dsw-alias-label-tertiary); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.orch-foot-dot { flex:0 0 auto; width:6px; height:6px; border-radius:50%; background:var(--dsw-alias-brand-primary); opacity:.75; }
.orch-foot-dot[data-mode="idea"] { background:var(--dsw-alias-state-business-primary); }
.orch-foot-sep { color:var(--dsw-alias-label-tertiary); }
.orch-foot-meta { flex:0 0 auto; color:var(--dsw-alias-label-tertiary); }
.orch-foot-actions { display:flex; align-items:center; gap:6px; flex:0 0 auto; margin-left:auto; }
.orch-input { width:100%; height:48px; min-height:48px; max-height:180px; resize:none; overflow-y:hidden; font:inherit; font-size:13px; line-height:1.5; padding:6px 10px; border-radius:10px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); transition:height .12s ease, border-color .12s ease; }
.orch-input[data-clamped="true"] { overflow-y:auto; }
.orch-input::placeholder { color:var(--dsw-alias-label-tertiary); }
.orch-input:focus { outline:none; border-color:var(--dsw-alias-brand-primary); }
.orch-composer-row { display:flex; align-items:center; gap:8px; }
.orch-hint { flex:1 1 auto; font-size:10px; color:var(--dsw-alias-label-tertiary); }
.orch-send { appearance:none; font:inherit; font-size:12px; font-weight:600; padding:6px 14px; border-radius:9px; border:1px solid var(--dsw-alias-brand-primary); background:var(--dsw-alias-brand-primary); color:var(--dsw-alias-label-primary-inverted); cursor:pointer; }
.orch-send:hover:not(:disabled) { background:var(--dsw-alias-button-primary-hover); border-color:var(--dsw-alias-button-primary-hover); }
.orch-send:disabled { opacity:.5; cursor:default; }
.orch-stop { appearance:none; font:inherit; font-size:12px; padding:6px 12px; border-radius:9px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); cursor:pointer; }
`

    /* ------------------------------------------------------------ wire -- */

    /** Make an id without depending on a secure-context crypto. */
    function makeId() {
      const cryptoApi = globalThis.crypto
      if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
        try {
          return cryptoApi.randomUUID()
        } catch {
          /* fall through */
        }
      }
      return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    }

    /**
     * Call one Host operation.
     * @param payload - request body; `op` names the operation.
     * @returns the parsed JSON response.
     */
    async function call(payload) {
      let response
      try {
        response = await fetch(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          credentials: 'same-origin',
        })
      } catch {
        const error = new Error('the orchestrator service is unreachable')
        error.kind = 'http'
        throw error
      }
      const text = await response.text()
      let parsed
      try {
        parsed = text === '' ? {} : JSON.parse(text)
      } catch {
        const error = new Error(`unreadable response (HTTP ${response.status})`)
        error.kind = 'http'
        throw error
      }
      if (!response.ok) {
        const error = new Error(parsed?.error ?? `HTTP ${response.status}`)
        error.kind = 'http'
        throw error
      }
      if (parsed?.ok === false) {
        const error = new Error(parsed.error ?? 'operation failed')
        error.kind = 'service'
        throw error
      }
      return parsed
    }

    /**
     * Turn a thrown failure into text a user can read.
     * @param cause - anything thrown.
     * @param translate - namespace translator.
     * @returns the message to show.
     */
    function failureText(cause, translate) {
      if (cause !== null && typeof cause === 'object' && cause.kind === 'http') {
        const detail = cause instanceof Error ? cause.message : ''
        return detail === '' ? translate('error.http') : `${translate('error.http')} (${detail})`
      }
      if (cause !== null && typeof cause === 'object' && cause.kind === 'session') {
        return translate('error.session')
      }
      return cause instanceof Error ? cause.message : String(cause)
    }

    /**
     * Stream one answer, dispatching each NDJSON frame.
     * @param payload - request body; must name the `send` operation.
     * @param handlers - frame callbacks.
     * @param signal - cancellation.
     */
    async function stream(payload, handlers, signal) {
      const response = await fetch(ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        credentials: 'same-origin',
        signal,
      })
      if (!response.ok || response.body === null) {
        let message = `HTTP ${response.status}`
        try {
          const parsed = JSON.parse(await response.text())
          if (typeof parsed?.error === 'string') message = parsed.error
        } catch {
          /* keep the status text */
        }
        throw new Error(message)
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const dispatch = (line) => {
        let frame
        try {
          frame = JSON.parse(line)
        } catch {
          return
        }
        if (frame.type === 'accepted') handlers.onAccepted?.(frame)
        else if (frame.type === 'delta') handlers.onDelta?.(frame.text ?? '')
        else if (frame.type === 'tool') handlers.onTool?.(frame)
        else if (frame.type === 'retry') handlers.onRetry?.(frame)
        else if (frame.type === 'done') handlers.onDone?.(frame)
        else if (frame.type === 'failed') handlers.onFailed?.(frame.error ?? 'the model request failed')
      }
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index = buffer.indexOf('\n')
        while (index >= 0) {
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (line !== '') dispatch(line)
          index = buffer.indexOf('\n')
        }
      }
      if (buffer.trim() !== '') dispatch(buffer.trim())
    }

    /* ------------------------------------------------- presentation -- */

    /** Read the persisted presentation state. */
    function readUi() {
      try {
        const parsed = JSON.parse(globalThis.localStorage?.getItem(UI_KEY) ?? '{}')
        return {
          mode: parsed?.mode === 'idea' ? 'idea' : 'workspace',
          railOpen: (parsed?.railOpen ?? parsed?.drawerOpen) !== false,
          activeIdeaId: typeof parsed?.activeIdeaId === 'string' ? parsed.activeIdeaId : '',
        }
      } catch {
        return { mode: 'workspace', railOpen: true, activeIdeaId: '' }
      }
    }

    /**
     * Merge new presentation state into storage.
     * @param patch - fields to change.
     */
    function writeUi(patch) {
      try {
        globalThis.localStorage?.setItem(UI_KEY, JSON.stringify({ ...readUi(), ...patch }))
      } catch {
        /* storage can be unavailable; presentation state is cosmetic */
      }
    }

    /**
     * Encode bytes as base64 without blowing the argument limit on large files.
     * @param bytes - binary payload.
     * @returns the base64 string.
     */
    function bytesToBase64(bytes) {
      let binary = ''
      const chunk = 0x8000
      for (let offset = 0; offset < bytes.length; offset += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunk))
      }
      return globalThis.btoa(binary)
    }

    /**
     * Read one picked, pasted, or dropped file into a queued attachment.
     *
     * The read itself starts on the first `await`, so the caller must start
     * every file's read before it drops its reference to the browser File.
     * An empty result is refused here: a queued attachment without bytes would
     * otherwise reach the Host as `data:image/png;base64,` and fail much later
     * with a message that cannot name the file.
     * @param file - browser File/Blob.
     * @returns the queue item.
     */
    async function readAttachment(file) {
      const name = typeof file.name === 'string' && file.name !== '' ? file.name : 'attachment'
      const buffer = await file.arrayBuffer()
      const bytes = new Uint8Array(buffer)
      const mimeType = typeof file.type === 'string' && file.type !== '' ? file.type : 'application/octet-stream'
      const data = bytes.length === 0 ? '' : bytesToBase64(bytes)
      if (data === '') throw new Error(`"${name}" is empty (0 bytes)`)
      const isImage = /^image\//i.test(mimeType)
      return {
        id: `att_${makeId()}`,
        name,
        mimeType,
        size: bytes.length,
        data,
        isImage,
        ...(isImage ? { dataUrl: `data:${mimeType};base64,${data}` } : {}),
      }
    }

    /**
     * Human byte count for a chip label.
     * @param bytes - size in bytes.
     * @returns a short label.
     */
    function attachmentSize(bytes) {
      const value = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
      return `${(value / 1024 / 1024).toFixed(1)} MB`
    }

    /**
     * The uppercase extension badge for a file chip.
     * @param name - display filename.
     * @returns at most four characters, or `FILE`.
     */
    function attachmentBadge(name) {
      const lower = String(name ?? '').toLowerCase()
      const dot = lower.lastIndexOf('.')
      if (dot < 0 || dot === lower.length - 1) return 'FILE'
      return lower.slice(dot + 1, dot + 5).toUpperCase()
    }

    /**
     * The attachment fields the Host needs to forward file paths.
     * @param attachment - stored or queued attachment.
     * @returns metadata for the dispatch request.
     */
    function toDispatchAttachment(attachment) {
      return {
        name: attachment.name,
        mimeType: attachment.mimeType,
        size: attachment.size,
        ...(typeof attachment.path === 'string' ? { path: attachment.path } : {}),
      }
    }

    /**
     * Turn one queued attachment into the wire fields the Host accepts.
     *
     * Images normally travel as a data URL; an item that lost its data URL
     * falls back to its base64 bytes so a send never carries an empty payload.
     * @param attachment - queued attachment.
     * @returns the wire attachment, or null when it holds no bytes.
     */
    function toWireAttachment(attachment) {
      const name = typeof attachment.name === 'string' && attachment.name !== '' ? attachment.name : 'attachment'
      const rawData = typeof attachment.data === 'string' ? attachment.data : ''
      const dataUrl = typeof attachment.dataUrl === 'string' ? attachment.dataUrl : ''
      const fromDataUrl = dataUrl.startsWith('data:') && dataUrl.includes(',')
        ? dataUrl.slice(dataUrl.indexOf(',') + 1)
        : ''
      const fromData = rawData.startsWith('data:') && rawData.includes(',')
        ? rawData.slice(rawData.indexOf(',') + 1)
        : rawData
      const base64 = fromData !== '' ? fromData : fromDataUrl
      if (base64 === '') return null
      return {
        name,
        mimeType: attachment.mimeType,
        size: attachment.size,
        ...(attachment.isImage === true && fromDataUrl !== ''
          ? { dataUrl }
          : { data: base64 }),
      }
    }

    /**
     * One attachment chip: an image thumbnail or an extension badge.
     *
     * An image with preview bytes is a button that opens the panel lightbox;
     * an image with only a path stays inert, exactly like a non-image file.
     * @param props - the attachment, copy namespace, preview handler, and the optional remove handler.
     */
    function AttachmentChip(props) {
      const { attachment, translate, onPreview, onRemove } = props
      const label = `${attachment.name} · ${attachmentSize(attachment.size)}`
      const previewable = attachment.isImage === true
        && typeof attachment.dataUrl === 'string'
        && attachment.dataUrl !== ''
      return h('div', {
        className: 'orch-attach-chip',
        'data-tip': label,
        'aria-label': label,
      },
      previewable
        ? h('button', {
          type: 'button',
          className: 'orch-attach-thumb-button',
          title: translate('attach.preview'),
          'aria-label': translate('attach.preview'),
          onClick: () => onPreview?.(attachment),
        }, h('img', { className: 'orch-attach-thumb', src: attachment.dataUrl, alt: '' }))
        : h('span', { className: 'orch-attach-badge' }, attachmentBadge(attachment.name)),
      onRemove === undefined
        ? null
        : h('button', {
          type: 'button',
          className: 'orch-attach-remove',
          title: translate('attach.remove'),
          'data-tip': translate('attach.remove'),
          'aria-label': translate('attach.remove'),
          onClick: () => onRemove(attachment.id),
        }, h(MiniIcon, { name: 'close', size: 10 })))
    }

    /** A 14px chevron. */
    function Chevron() {
      return h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', 'aria-hidden': true },
        h('path', {
          d: 'M4 6l4 4 4-4', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        }))
    }

    /** The panel glyph: one lead node with two workers. */
    function Glyph(props) {
      return h('svg', {
        width: props?.size ?? 14, height: props?.size ?? 14, viewBox: '0 0 16 16', 'aria-hidden': true,
      },
      h('g', { fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' },
        h('path', { d: 'M8 5.6v2.2' }),
        h('path', { d: 'M6 9.2 3.9 11.3' }),
        h('path', { d: 'M10 9.2 12.1 11.3' })),
      h('circle', { cx: 8, cy: 3.4, r: 1.5, fill: 'currentColor' }),
      h('circle', { cx: 3.1, cy: 12.3, r: 1.5, fill: 'currentColor' }),
      h('circle', { cx: 12.9, cy: 12.3, r: 1.5, fill: 'currentColor' }),
      h('circle', { cx: 8, cy: 8.1, r: 2.3, fill: 'currentColor' }))
    }

    /**
     * Split one message into text and fenced code-block parts.
     *
     * Only fenced blocks are recognised; everything else keeps the bubble's
     * `pre-wrap` text formatting. Each block carries its own copy control, so a
     * drafted prompt can be copied without the surrounding conversation, while
     * the message action bar keeps copying the whole reply. A prompt block also
     * carries the explicit dispatch controls: the user approves the destination
     * inline before anything reaches the worker session.
     * @param text - the message body.
     * @param options - message identity, block UI state, handlers and copy strings.
     * @returns React children for the bubble.
     */
    function renderBody(text, options) {
      const children = []
      const pattern = /```([^\n`]*)\n([\s\S]*?)(?:```|$)/g
      let cursor = 0
      let match
      let index = 0
      while ((match = pattern.exec(text)) !== null) {
        const before = text.slice(cursor, match.index)
        if (before.trim() !== '') {
          const key = `t${index++}`
          children.push(h('div', { key, className: 'orch-md' }, ...renderMarkdownBlocks(before, key)))
        }
        const code = match[2].replace(/\n$/, '')
        const blockKey = `${options.messageId}#${index}`
        const copiedBlock = options.copiedKey === blockKey
        const language = match[1].trim()
        const normalized = language.toLowerCase()
        const promptBlock = normalized !== ''
          && (normalized === 'text' || normalized === 'markdown' || normalized === 'md' || normalized === 'prompt')
        const label = language === ''
          ? options.translate('code.block')
          : promptBlock
            ? options.translate('code.prompt')
            : language
        const send = options.send
        const sendable = promptBlock && send !== undefined && send.enabled === true
        const sent = sendable ? send.sentBlocks?.[blockKey] : undefined
        const confirming = sendable && send.pending?.blockKey === blockKey ? send.pending : null
        const sending = confirming !== null && send.sendingBlock === blockKey
        const sendActions = sendable && sent === undefined && confirming === null
          ? h('span', { className: 'orch-code-actions' },
            h('button', {
              type: 'button',
              className: 'orch-code-send orch-code-send--icon',
              'data-tip': options.translate('send.workerHint'),
              'aria-label': options.translate('send.worker'),
              disabled: send.sendingBlock !== '',
              onClick: () => send.onAsk(blockKey, code, 'active'),
            },
            h(MiniIcon, { name: 'arrow', size: 11 })),
            h('button', {
              type: 'button',
              className: 'orch-code-send orch-code-send--icon',
              'data-tip': options.translate('send.newSessionHint'),
              'aria-label': options.translate('send.newSession'),
              disabled: send.sendingBlock !== '',
              onClick: () => send.onAsk(blockKey, code, 'new'),
            },
            h(MiniIcon, { name: 'plus', size: 11 })))
          : null
        const sentState = sendable && sent !== undefined
          ? h('span', { className: 'orch-code-sent', role: 'status', 'aria-live': 'polite' },
            h('span', null, options.translate('send.sent', { title: sent.title })),
            h('button', {
              type: 'button',
              className: 'orch-link',
              onClick: () => send.onAgain(blockKey),
            }, options.translate('send.again')))
          : null
        const confirmRow = confirming === null
          ? null
          : h('div', { className: 'orch-code-confirm', role: 'group', 'aria-label': options.translate('send.worker') },
            h('span', { className: 'orch-code-confirm-text' }, confirming.target === 'new'
              ? options.translate('send.confirmNew')
              : options.translate('send.confirmActive', {
                title: send.activeSessionTitle ?? options.translate('send.activeFallback'),
              })),
            h('button', {
              type: 'button',
              className: 'orch-btn',
              'data-tone': 'accent',
              disabled: sending,
              onClick: () => send.onConfirm(blockKey, code, confirming.target),
            }, sending ? options.translate('send.sending') : options.translate('send.approve')),
            h('button', {
              type: 'button',
              className: 'orch-btn',
              disabled: sending,
              onClick: () => send.onCancel(),
            }, options.translate('action.cancel')))
        children.push(h('div', {
          key: `c${index++}`,
          className: 'orch-code',
          role: 'group',
          'aria-label': label,
        },
        h('div', { className: 'orch-code-head' },
          h('span', { className: 'orch-code-lang', title: language === '' ? label : language }, label),
          sendActions,
          sentState,
          h('button', {
            type: 'button',
            className: 'orch-code-copy',
            'data-state': copiedBlock ? 'done' : undefined,
            'data-tip': copiedBlock ? options.translate('action.copied') : options.translate('action.copyCode'),
            'aria-label': copiedBlock ? options.translate('action.copied') : options.translate('action.copyCode'),
            'aria-live': 'polite',
            onClick: () => options.onCopy(blockKey, code),
          },
          h(MiniIcon, { name: copiedBlock ? 'check' : 'copy', size: 12 }))),
        confirmRow,
        h('pre', { 'data-language': language === '' ? undefined : language }, h('code', null, code))))
        cursor = match.index + match[0].length
      }
      const tail = text.slice(cursor)
      if (tail.trim() !== '') {
        const key = `t${index++}`
        children.push(h('div', { key, className: 'orch-md' }, ...renderMarkdownBlocks(tail, key)))
      }
      if (children.length === 0) {
        children.push(h('div', { key: 't0', className: 'orch-md' }, ...renderMarkdownBlocks(text, 't0')))
      }
      return children
    }

    /**
     * Render one non-fenced message segment as lightweight Markdown.
     *
     * Headings, lists, paragraphs, bold, italic and inline code become real DOM
     * elements. Fenced blocks never reach this function because renderBody
     * splits them into their own copyable cards first.
     * @param text - the message segment.
     * @param keyPrefix - stable key prefix for React children.
     * @returns rendered block elements.
     */
    function renderMarkdownBlocks(text, keyPrefix) {
      const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
      const blocks = []
      const headingPattern = /^\s{0,3}(#{1,4})\s+(.+?)\s*#*\s*$/
      const bulletPattern = /^\s{0,3}[-*+]\s+(.+)$/
      const numberedPattern = /^\s{0,3}\d+[.)]\s+(.+)$/
      let index = 0
      let serial = 0
      const nextKey = () => `${keyPrefix}-b${serial++}`
      while (index < lines.length) {
        const line = lines[index]
        if (line.trim() === '') {
          index += 1
          continue
        }
        const heading = headingPattern.exec(line)
        if (heading !== null) {
          const level = heading[1].length
          blocks.push(h(`h${level}`, {
            key: nextKey(),
            className: 'orch-md-heading',
            'data-level': String(level),
          }, ...renderInline(heading[2], `${keyPrefix}-h${serial}`)))
          index += 1
          continue
        }
        if (bulletPattern.test(line)) {
          const items = []
          while (index < lines.length) {
            const item = bulletPattern.exec(lines[index])
            if (item === null) break
            items.push(h('li', { key: `${keyPrefix}-li${serial++}` },
              ...renderInline(item[1], `${keyPrefix}-li${serial}`)))
            index += 1
          }
          blocks.push(h('ul', { key: nextKey(), className: 'orch-md-list' }, ...items))
          continue
        }
        if (numberedPattern.test(line)) {
          const items = []
          while (index < lines.length) {
            const item = numberedPattern.exec(lines[index])
            if (item === null) break
            items.push(h('li', { key: `${keyPrefix}-li${serial++}` },
              ...renderInline(item[1], `${keyPrefix}-li${serial}`)))
            index += 1
          }
          blocks.push(h('ol', { key: nextKey(), className: 'orch-md-list' }, ...items))
          continue
        }
        const paragraph = []
        while (index < lines.length) {
          const current = lines[index]
          if (current.trim() === '') break
          if (headingPattern.test(current) || bulletPattern.test(current) || numberedPattern.test(current)) break
          paragraph.push(current.trim())
          index += 1
        }
        if (paragraph.length === 0) {
          index += 1
          continue
        }
        blocks.push(h('p', { key: nextKey(), className: 'orch-md-p' },
          ...renderInline(paragraph.join(' '), `${keyPrefix}-p${serial}`)))
      }
      return blocks
    }

    /**
     * Render inline Markdown tokens without trusting HTML.
     * @param text - inline text.
     * @param keyPrefix - stable key prefix for React children.
     * @returns text nodes and styled spans.
     */
    function renderInline(text, keyPrefix) {
      const source = String(text ?? '')
      const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*)/g
      const children = []
      let cursor = 0
      let index = 0
      let match
      while ((match = pattern.exec(source)) !== null) {
        if (match.index > cursor) children.push(source.slice(cursor, match.index))
        const token = match[0]
        if (token.startsWith('`')) {
          children.push(h('code', {
            key: `${keyPrefix}-i${index++}`,
            className: 'orch-md-code',
          }, token.slice(1, -1)))
        } else if (token.startsWith('**')) {
          children.push(h('strong', { key: `${keyPrefix}-i${index++}` },
            ...renderInline(token.slice(2, -2), `${keyPrefix}-i${index}`)))
        } else {
          children.push(h('em', { key: `${keyPrefix}-i${index++}` },
            ...renderInline(token.slice(1, -1), `${keyPrefix}-i${index}`)))
        }
        cursor = pattern.lastIndex
      }
      if (cursor < source.length) children.push(source.slice(cursor))
      return children.length === 0 ? [source] : children
    }

    /**
     * The instruction a "Send to left session" action should carry: the last
     * fenced block when the reply drafted one, otherwise the whole reply.
     * @param text - assistant message body.
     * @returns the payload for the worker session.
     */
    function draftedPrompt(text) {
      const pattern = /```[^\n`]*\n([\s\S]*?)(?:```|$)/g
      let last = ''
      let match
      while ((match = pattern.exec(text)) !== null) last = match[1]
      const trimmed = last.trim()
      return trimmed === '' ? text.trim() : trimmed
    }

    /** A plus, pencil or bin glyph. */
    function MiniIcon(props) {
      const paths = {
        plus: 'M8 3.5v9M3.5 8h9',
        pencil: 'M3.5 12.5l.6-2.6 6-6 2 2-6 6-2.6.6z',
        bin: 'M3.5 4.5h9M6.2 4.5V3.2h3.6v1.3M4.8 4.5l.6 8h5.2l.6-8',
        drawer: 'M3 4.5h10M3 8h10M3 11.5h10',
        copy: 'M5.5 5.5h7v7h-7zM3.5 10.5v-7h7',
        arrow: 'M3 8h9M9 5l3 3-3 3',
        check: 'M3.5 8.5l3 3 6-7',
        refresh: 'M13 8a5 5 0 1 1-1.6-3.7M13 2.5V5h-2.5',
        close: 'M4 4l8 8M12 4l-8 8',
        chevronLeft: 'M10 4L6 8l4 4',
        chevronRight: 'M6 4l4 4-4 4',
        chevronDown: 'M4 6l4 4 4-4',
        pulse: 'M2.5 8h2l1.5-3.5 2 7 1.5-3.5h4',
        more: 'M4 8h.01M8 8h.01M12 8h.01',
      }
      const size = props.size ?? 12
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true },
        h('path', {
          d: paths[props.name] ?? paths.plus, fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
        }))
    }

    /**
     * The transcript row for one message.
     * @param props - the message, host actions and per-row state.
     */
    function MessageRow(props) {
      const {
        message, translate, onDispatch, onCopy, onCopyBlock, copiedBlockKey,
        dispatching, dispatched, copied, canDispatch, isLastAssistant, onRegenerate, regenerating,
        dispatchTitle, handoffAttachments, send, onPreview,
      } = props
      const attachments = Array.isArray(message.attachments) ? message.attachments : []
      return h('div', { className: 'orch-msg', 'data-role': message.role },
        h('div', { className: 'orch-bubble', 'data-streaming': 'false' },
          attachments.length > 0
            ? h('div', {
              className: 'orch-bubble-attach',
              role: 'list',
              'aria-label': translate('action.attach'),
            }, attachments.map(attachment => h(AttachmentChip, {
              key: attachment.id ?? attachment.path ?? attachment.name,
              attachment,
              translate,
              onPreview,
            })))
            : null,
          h('div', { className: 'orch-bubble-body' }, renderBody(message.text, {
            messageId: message.id,
            copiedKey: copiedBlockKey,
            onCopy: onCopyBlock,
            translate,
            send,
          }))),
        h('div', { className: 'orch-meta' },
          message.role === 'assistant' && message.model
            ? h('span', { className: 'orch-meta-model' }, `${message.provider ?? ''}/${message.model}`)
            : null,
          message.interrupted === true
            ? h('span', { className: 'orch-stopped' }, translate('action.stopped'))
            : null,
          h('button', {
            type: 'button',
            className: 'orch-action',
            'data-state': copied ? 'done' : undefined,
            'data-tip': copied ? translate('action.copied') : translate('action.copy'),
            'aria-label': copied ? translate('action.copied') : translate('action.copy'),
            onClick: () => onCopy(message.id, message.text),
          },
          h(MiniIcon, { name: copied ? 'check' : 'copy', size: 14 })),
          message.role === 'assistant' && canDispatch
            ? h('button', {
              type: 'button',
              className: 'orch-action',
              'data-state': dispatched ? 'done' : undefined,
              'data-tip': dispatchTitle ?? translate('action.dispatchHint'),
              'aria-label': translate('action.dispatch'),
              'aria-busy': dispatching ? 'true' : undefined,
              disabled: dispatching,
              onClick: () => onDispatch(message.id, message.text, handoffAttachments),
            },
            h(MiniIcon, { name: dispatched ? 'check' : 'arrow', size: 14 }))
            : null,
          message.role === 'assistant' && isLastAssistant
            ? h('button', {
              type: 'button',
              className: 'orch-action',
              'data-tip': translate('action.regenerate'),
              'aria-label': translate('action.regenerate'),
              'aria-busy': regenerating ? 'true' : undefined,
              disabled: regenerating,
              onClick: () => onRegenerate(),
            },
            h(MiniIcon, { name: 'refresh', size: 14 }))
            : null))
    }

    /**
     * The whole panel.
     * @param props - framework-injected `sessionId`, copy, and the Host bridge.
     */
    function OrchestratorPanel(props) {
      const { sessionId, translate, openWorkspace, getActiveSessionId, markPaneOpen } = props
      const [ui, setUi] = useState(readUi)
      const [boot, setBoot] = useState(null)
      const [thread, setThread] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState('')
      const [note, setNote] = useState('')
      const [draft, setDraft] = useState('')
      const [live, setLive] = useState('')
      const [streaming, setStreaming] = useState(false)
      const [busy, setBusy] = useState('')
      const [liveThreadId, setLiveThreadId] = useState('')
      const [activity, setActivity] = useState('')
      const [confirmCompact, setConfirmCompact] = useState(false)
      const [confirmClear, setConfirmClear] = useState(false)
      const [copiedId, setCopiedId] = useState('')
      const [copiedBlockKey, setCopiedBlockKey] = useState('')
      const [dispatchingId, setDispatchingId] = useState('')
      const [dispatchedId, setDispatchedId] = useState('')
      const [pendingSend, setPendingSend] = useState(null)
      const [sendingBlock, setSendingBlock] = useState('')
      const [sentBlocks, setSentBlocks] = useState({})
      const [editingId, setEditingId] = useState('')
      const [editingTitle, setEditingTitle] = useState('')
      const [pendingDeleteId, setPendingDeleteId] = useState('')
      const [summaryOpen, setSummaryOpen] = useState(false)
      const [railAuto, setRailAuto] = useState(false)
      const [promoteMenu, setPromoteMenu] = useState(false)
      const [overflowMenu, setOverflowMenu] = useState(false)
      const [modelMenu, setModelMenu] = useState(false)
      const [attachmentQueue, setAttachmentQueue] = useState([])
      const [preparingAttachments, setPreparingAttachments] = useState(0)
      const [composerAttention, setComposerAttention] = useState(false)
      const [previewImage, setPreviewImage] = useState(null)
      const [showJumpToLatest, setShowJumpToLatest] = useState(false)
      const [tooltip, setTooltip] = useState(null)
      const [dragging, setDragging] = useState(false)
      const [projectForm, setProjectForm] = useState(null)
      const [creatingProject, setCreatingProject] = useState(false)
      const abortRef = useRef(null)
      const attachmentQueueRef = useRef([])
      const attachmentWorkRef = useRef(Promise.resolve())
      const attentionTimerRef = useRef(null)
      const fileRef = useRef(null)
      const modelRef = useRef(null)
      const rootRef = useRef(null)
      const scrollRef = useRef(null)
      const commitRenameRef = useRef('')
      const sendingRef = useRef('')
      const sendRef = useRef(null)
      const textareaRef = useRef(null)
      const stopRef = useRef(null)
      const focusStopRef = useRef(false)
      const onboardedRef = useRef('')
      const sawMessagesRef = useRef(false)

      const setPresentation = useCallback((patch) => {
        writeUi(patch)
        setUi(current => ({ ...current, ...patch }))
      }, [])

      /** Cancel the composer attention nudge and its pending timer. */
      const clearComposerAttention = useCallback(() => {
        if (attentionTimerRef.current !== null) {
          globalThis.clearTimeout(attentionTimerRef.current)
          attentionTimerRef.current = null
        }
        setComposerAttention(current => (current === true ? false : current))
      }, [])

      /**
       * Replace the attachment queue in one place.
       *
       * The ref mirrors the state so a submit that ran while reads were still
       * finishing sees the merged queue instead of a stale render snapshot.
       * @param update - next array, or a function of the current one.
       */
      const updateAttachmentQueue = useCallback((update) => {
        const next = typeof update === 'function' ? update(attachmentQueueRef.current) : update
        attachmentQueueRef.current = next
        setAttachmentQueue(next)
        if (next.length === 0) clearComposerAttention()
      }, [clearComposerAttention])

      /** Show the drawn tooltip above the [data-tip] anchor under the pointer. */
      const onTooltipOver = useCallback((event) => {
        const anchor = event?.target?.closest?.('[data-tip]')
        if (anchor === null || anchor === undefined) return
        const text = anchor.getAttribute?.('data-tip')
        if (typeof text !== 'string' || text === '') return
        const rect = anchor.getBoundingClientRect?.()
        if (rect === undefined || rect === null) return
        const rootRect = rootRef.current?.getBoundingClientRect?.()
        const leftEdge = (rootRect?.left ?? 0) + 8
        const rightEdge = (rootRect?.right ?? globalThis.innerWidth ?? rect.right) - 8
        const half = Math.min(TOOLTIP_MAX_WIDTH / 2, Math.max(0, (rightEdge - leftEdge) / 2))
        const center = rect.left + (typeof rect.width === 'number' ? rect.width : 0) / 2
        const x = Math.min(Math.max(center, leftEdge + half), rightEdge - half)
        setTooltip({ text, x, y: rect.top - 8 })
      }, [])

      /** Clear the tooltip when the pointer leaves the anchored control. */
      const onTooltipOut = useCallback((event) => {
        const anchor = event?.target?.closest?.('[data-tip]')
        if (anchor === null || anchor === undefined) return
        const next = event?.relatedTarget?.closest?.('[data-tip]')
        if (next === anchor) return
        setTooltip(null)
      }, [])

      /**
       * Fit the composer to its content, then clamp and scroll at the cap.
       * @param node - the textarea, when mounted.
       * @param value - its current draft.
       */
      const resizeComposer = useCallback((node, value) => {
        if (node === null || node === undefined || node.style === undefined) return
        if (value === '') {
          node.style.height = `${COMPOSER_MIN_HEIGHT}px`
          if (node.dataset !== undefined) node.dataset.clamped = 'false'
          return
        }
        // Reset first so scrollHeight reflects the content, not the old height.
        node.style.height = 'auto'
        const border = Math.max(0, (node.offsetHeight ?? 0) - (node.clientHeight ?? 0))
        const content = Math.max(0, (node.scrollHeight ?? 0) + border)
        const height = Math.max(COMPOSER_MIN_HEIGHT, Math.min(COMPOSER_MAX_HEIGHT, content))
        node.style.height = `${height}px`
        if (node.dataset !== undefined) node.dataset.clamped = content > COMPOSER_MAX_HEIGHT ? 'true' : 'false'
      }, [])

      /** Re-measure after any draft change, including programmatic restores. */
      useLayoutEffect(() => {
        resizeComposer(textareaRef.current, draft)
      }, [draft, resizeComposer])

      const ideaThreads = boot?.ideaThreads ?? []
      const workspaceThread = boot?.workspaceThread ?? null
      const models = boot?.models ?? []

      /**
       * Add picked, pasted, or dropped files to the queue.
       *
       * Every read starts synchronously, before the picking handler resets the
       * file input, and the files are read concurrently. A read that produces
       * no bytes is refused by filename instead of being queued as an empty
       * data URL; the merge is chained so a submit can await it.
       * @param files - iterable of browser Files.
       * @returns when the batch has been merged into the queue.
       */
      const queueFiles = useCallback((files) => {
        const list = Array.from(files ?? []).filter(Boolean)
        if (list.length === 0) return Promise.resolve()
        const accepted = list.slice(0, MAX_ATTACHMENTS)
        const problems = []
        if (list.length > MAX_ATTACHMENTS) problems.push(translate('attach.tooMany'))
        // Focus before any file content is read, so a large image cannot delay
        // typing. Empty and oversized files are not accepted and must not
        // steal focus from whatever the user was doing.
        const focusable = accepted.filter(file => typeof file.size !== 'number'
          || (file.size > 0 && file.size <= MAX_ATTACHMENT_BYTES))
        if (focusable.length > 0 && previewImage === null) {
          const active = globalThis.document?.activeElement
          if (active !== textareaRef.current) textareaRef.current?.focus?.()
        }
        const jobs = accepted.map((file) => {
          if (typeof file.size === 'number' && file.size > MAX_ATTACHMENT_BYTES) {
            problems.push(translate('attach.tooLarge', { name: file.name ?? 'file' }))
            return Promise.resolve(null)
          }
          setPreparingAttachments(count => count + 1)
          return readAttachment(file)
            .catch((cause) => {
              const key = cause instanceof Error && /is empty/i.test(cause.message)
                ? 'attach.empty'
                : 'attach.unreadable'
              problems.push(translate(key, { name: file.name ?? 'attachment' }))
              return null
            })
            .finally(() => setPreparingAttachments(count => Math.max(0, count - 1)))
        })
        const work = attachmentWorkRef.current.then(async () => {
          const queued = (await Promise.all(jobs)).filter(Boolean)
          if (queued.length > 0) {
            updateAttachmentQueue(current => [...current, ...queued].slice(-MAX_ATTACHMENTS))
            if (previewImage === null) {
              if (attentionTimerRef.current !== null) globalThis.clearTimeout(attentionTimerRef.current)
              setComposerAttention(true)
              attentionTimerRef.current = globalThis.setTimeout(() => {
                attentionTimerRef.current = null
                setComposerAttention(false)
              }, 1600)
            }
          }
          if (problems.length > 0) setError(problems.join(' '))
        })
        attachmentWorkRef.current = work.catch(() => {})
        return attachmentWorkRef.current
      }, [previewImage, translate, updateAttachmentQueue])

      /** Remove one queued attachment. */
      const removeAttachment = useCallback((id) => {
        updateAttachmentQueue(current => current.filter(item => item.id !== id))
      }, [updateAttachmentQueue])

      /**
       * Opening the tab in a workspace records it as open there.
       *
       * The generation bump happens before the write, so a restore that read the
       * previous state cannot close the pane the user just opened.
       */
      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '') return
        markPaneOpen?.(sessionId)
      }, [markPaneOpen, sessionId])

      /** Load the workspace thread and Idea-mode inventory. */
      const bootstrap = useCallback(async () => {
        setLoading(true)
        setError('')
        const request = { op: 'bootstrap', sessionId, activeSessionId: getActiveSessionId?.() }
        try {
          let data = await call(request)
          // A cold launch can render the panel before the Host has the Session
          // open, so an unresolved workspace is retried briefly instead of
          // staying "No workspace" until the user switches away and back.
          for (let attempt = 0; attempt < COLD_START_RETRIES && data.workspace == null; attempt += 1) {
            await new Promise(resolve => globalThis.setTimeout(resolve, COLD_START_RETRY_MS * (attempt + 1)))
            data = await call({ ...request, activeSessionId: getActiveSessionId?.() })
          }
          setBoot({
            workspace: data.workspace ?? null,
            workspaceThread: data.workspaceThread ?? null,
            ideaThreads: data.ideaThreads ?? [],
            models: data.models ?? [],
            defaults: data.defaults ?? { provider: '', model: '' },
            limits: data.limits ?? {},
            paths: data.paths ?? {},
            sessionContext: data.sessionContext ?? null,
            worker: data.worker ?? null,
            contextPercent: data.contextPercent ?? data.sessionContext?.percent ?? null,
            contextThreshold: data.contextThreshold ?? 70,
          })
          return data
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
          return null
        } finally {
          setLoading(false)
        }
      }, [getActiveSessionId, sessionId])

      useEffect(() => { void bootstrap() }, [bootstrap])

      /** Select the thread the current mode shows, fetching it when needed. */
      useEffect(() => {
        if (boot === null) return
        let alive = true
        if (ui.mode === 'workspace') {
          const summary = boot.workspaceThread
          if (summary === null) {
            setThread(null)
            return () => { alive = false }
          }
          setThread(current => (current !== null && current.id === summary.id ? current : summary))
          // The Host owns the transcript, so a mode switch re-reads it instead of
          // trusting the copy captured at bootstrap.
          call({ op: 'getThread', threadId: summary.id })
            .then(data => { if (alive) setThread(data.thread ?? summary) })
            .catch(() => {})
          return () => { alive = false }
        }
        const desired = boot.ideaThreads.find(entry => entry.id === ui.activeIdeaId) ?? boot.ideaThreads[0]
        if (desired === undefined) {
          setThread(null)
          return () => { alive = false }
        }
        if (desired.id !== ui.activeIdeaId) setPresentation({ activeIdeaId: desired.id })
        call({ op: 'getThread', threadId: desired.id })
          .then(data => { if (alive) setThread(data.thread ?? null) })
          .catch(cause => { if (alive) setError(cause instanceof Error ? cause.message : String(cause)) })
        return () => { alive = false }
        // `boot` identity changes only after a Host round-trip or a mutation.
      }, [boot, ui.mode, ui.activeIdeaId, setPresentation])

      /** Close the model popover on an outside press or Escape. */
      useEffect(() => {
        if (modelMenu === false) return undefined
        const onPointerDown = (event) => {
          const anchor = modelRef.current
          if (anchor !== null && typeof anchor.contains === 'function' && anchor.contains(event.target)) return
          setModelMenu(false)
        }
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          setModelMenu(false)
        }
        globalThis.document?.addEventListener?.('mousedown', onPointerDown, true)
        globalThis.document?.addEventListener?.('keydown', onKeyDown, true)
        return () => {
          globalThis.document?.removeEventListener?.('mousedown', onPointerDown, true)
          globalThis.document?.removeEventListener?.('keydown', onKeyDown, true)
        }
      }, [modelMenu])

      /** The lightbox owns Escape and keeps the panel behind it from scrolling. */
      useEffect(() => {
        if (previewImage === null) return undefined
        const doc = globalThis.document
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          setPreviewImage(null)
        }
        doc?.addEventListener?.('keydown', onKeyDown, true)
        const bodyStyle = doc?.body?.style
        const previousOverflow = bodyStyle?.overflow
        if (bodyStyle !== undefined) bodyStyle.overflow = 'hidden'
        return () => {
          doc?.removeEventListener?.('keydown', onKeyDown, true)
          if (bodyStyle !== undefined) bodyStyle.overflow = previousOverflow ?? ''
        }
      }, [previewImage])

      /** A drawn tooltip never survives Escape. */
      useEffect(() => {
        if (tooltip === null) return undefined
        const doc = globalThis.document
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          setTooltip(null)
        }
        doc?.addEventListener?.('keydown', onKeyDown, true)
        return () => doc?.removeEventListener?.('keydown', onKeyDown, true)
      }, [tooltip])

      /** Drop the composer attention timer with the panel. */
      useEffect(() => () => {
        if (attentionTimerRef.current !== null) {
          globalThis.clearTimeout(attentionTimerRef.current)
          attentionTimerRef.current = null
        }
      }, [])

      /** Keep the transcript pinned to its newest row. */
      useEffect(() => {
        const node = scrollRef.current
        if (node === null) return
        node.scrollTop = node.scrollHeight
      }, [thread, live, liveThreadId, streaming, activity])

      /** Show the jump control only while the newest row is out of view. */
      useEffect(() => {
        const node = scrollRef.current
        if (node === null || node === undefined) return undefined
        const update = () => {
          const distance = node.scrollHeight - node.scrollTop - node.clientHeight
          setTooltip(null)
          setShowJumpToLatest(distance > JUMP_THRESHOLD)
        }
        update()
        node.addEventListener?.('scroll', update, { passive: true })
        return () => node.removeEventListener?.('scroll', update)
      }, [thread?.id, ui.mode])

      /** A pending compaction confirmation never follows the user to another thread. */
      useEffect(() => {
        setConfirmCompact(false)
        setConfirmClear(false)
        setPromoteMenu(false)
        setOverflowMenu(false)
        setModelMenu(false)
        setProjectForm(null)
      }, [thread?.id, ui.mode])

      /**
       * Collapse the Idea rail before it squeezes the transcript: the right
       * sidebar can be dragged down to about 300px, where a 200px rail would
       * leave no usable chat column.
       */
      useEffect(() => {
        const node = rootRef.current
        if (node === null || typeof ResizeObserver === 'undefined') return undefined
        const observer = new ResizeObserver((entries) => {
          const width = entries[0]?.contentRect?.width ?? node.clientWidth
          setRailAuto(width > 0 && width < 420)
        })
        observer.observe(node)
        return () => observer.disconnect()
      }, [])

      /**
       * Keep keyboard focus on the Stop control after Send swaps itself out, and
       * only then: a pointer user's focus should not be stolen mid-typing.
       */
      useEffect(() => {
        if (focusStopRef.current !== true) return
        focusStopRef.current = false
        if (streaming) stopRef.current?.focus()
      }, [streaming])

      const refreshBoot = useCallback(async (nextThread) => {
        const data = await call({ op: 'bootstrap', sessionId })
        setBoot({
          workspace: data.workspace ?? null,
          workspaceThread: nextThread !== undefined && nextThread !== null && nextThread.mode === 'workspace'
            ? nextThread
            : data.workspaceThread ?? null,
          ideaThreads: data.ideaThreads ?? [],
          models: data.models ?? [],
          defaults: data.defaults ?? { provider: '', model: '' },
          limits: data.limits ?? {},
          paths: data.paths ?? {},
          sessionContext: data.sessionContext ?? null,
          contextPercent: data.contextPercent ?? data.sessionContext?.percent ?? null,
          contextThreshold: data.contextThreshold ?? 70,
        })
        return data
      }, [sessionId])

      const modelKey = thread === null ? '' : `${thread.provider ?? ''}\u0000${thread.model ?? ''}`
      const hasSelection = modelKey !== '' && modelKey !== '\u0000'
      const currentModelLabel = useMemo(() => {
        if (thread === null || hasSelection === false) return null
        const group = models.find(entry => entry.id === thread.provider)
        return group?.models?.find(entry => entry.id === thread.model)?.name ?? thread.model
      }, [hasSelection, models, thread])
      const effortInfo = useMemo(() => {
        if (thread === null) return null
        const group = models.find(entry => entry.id === thread.provider)
        const model = group?.models?.find(entry => entry.id === thread.model)
        const reasoning = model?.reasoning
        const efforts = Array.isArray(reasoning?.efforts)
          ? reasoning.efforts.filter(entry => entry !== null && typeof entry === 'object'
            && typeof entry.id === 'string' && entry.id !== '')
          : []
        return efforts.length > 0 ? { ...reasoning, efforts } : null
      }, [models, thread])

      /** Apply one selection from the model popover. */
      const onModelChange = useCallback(async (provider, model) => {
        setModelMenu(false)
        if (typeof provider !== 'string' || typeof model !== 'string' || thread === null) return
        if (provider === thread.provider && model === thread.model) return
        setBusy('model')
        try {
          const data = await call({ op: 'setModel', threadId: thread.id, provider, model })
          const nextEffort = typeof data.thread?.effort === 'string' ? data.thread.effort : (thread.effort ?? '')
          setThread(previous => (previous === null ? previous : { ...previous, provider, model, effort: nextEffort }))
          setBoot(previous => {
            if (previous === null) return previous
            return {
              ...previous,
              workspaceThread: previous.workspaceThread !== null && previous.workspaceThread.id === thread.id
                ? { ...previous.workspaceThread, provider, model, effort: nextEffort }
                : previous.workspaceThread,
              ideaThreads: previous.ideaThreads.map(entry => entry.id === thread.id
                ? { ...entry, provider, model, effort: nextEffort }
                : entry),
            }
          })
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setBusy('')
        }
      }, [thread])

      /** Persist the selected reasoning effort for this thread. */
      const onEffortChange = useCallback(async (effort) => {
        if (thread === null || busy === 'model') return
        if ((thread.effort ?? '') === effort) return
        setBusy('model')
        setError('')
        try {
          const data = await call({ op: 'setEffort', threadId: thread.id, effort })
          const nextEffort = typeof data.thread?.effort === 'string' ? data.thread.effort : effort
          setThread(previous => (previous === null ? previous : { ...previous, effort: nextEffort }))
          setBoot(previous => {
            if (previous === null) return previous
            return {
              ...previous,
              workspaceThread: previous.workspaceThread !== null && previous.workspaceThread.id === thread.id
                ? { ...previous.workspaceThread, effort: nextEffort }
                : previous.workspaceThread,
              ideaThreads: previous.ideaThreads.map(entry => entry.id === thread.id
                ? { ...entry, effort: nextEffort }
                : entry),
            }
          })
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setBusy('')
        }
      }, [busy, thread])

      /**
       * Stream one turn and fold its frames into the visible thread.
       * @param request - Host operation payload.
       * @param options - addressed thread, text to restore on failure, and whether restoring is wanted.
       */
      const runTurn = useCallback(async (request, options) => {
        const sentThreadId = options.sentThreadId
        focusStopRef.current = typeof document !== 'undefined' && document.activeElement === sendRef.current
        setError('')
        setNote('')
        setLive('')
        setLiveThreadId(sentThreadId)
        setStreaming(true)
        const controller = new globalThis.AbortController()
        abortRef.current = controller
        let accepted = false
        /** Apply a frame only while the thread that opened the stream is still the one addressed. */
        const keep = (frame) => frame !== undefined && frame.thread !== undefined && frame.thread.id === sentThreadId
        const restoreDraft = () => {
          if (options.restoreDraft !== true || typeof options.text !== 'string') return
          setDraft(current => (current === '' ? options.text : current))
        }
        /** A failed send must keep the chips the composer had before the attempt. */
        const restoreAttachments = () => {
          if (accepted || options.restoreAttachments !== true || Array.isArray(options.sentAttachments) === false) return
          if (options.sentAttachments.length === 0) return
          updateAttachmentQueue((current) => {
            const present = new Set(current.map(item => item.id))
            const missing = options.sentAttachments.filter(item => present.has(item.id) === false)
            return missing.length === 0 ? current : [...missing, ...current]
          })
        }
        try {
          await stream(request, {
            onAccepted: (frame) => {
              accepted = true
              if (keep(frame) === false) return
              setThread(current => (current !== null && current.id === sentThreadId ? frame.thread : current))
              if (options.clearAttachments === true) {
                const sentIds = new Set((options.sentAttachments ?? []).map(item => item.id).filter(Boolean))
                updateAttachmentQueue(current => (sentIds.size === 0
                  ? []
                  : current.filter(item => sentIds.has(item.id) === false)))
              }
            },
            onDelta: (chunk) => setLive(current => current + chunk),
            onTool: (frame) => setActivity(typeof frame.label === 'string' && frame.label !== '' ? frame.label : frame.name),
            // The Host automatically continues a stalled onboarding turn; keep the
            // same spinner and label running across that hidden retry.
            onRetry: () => setActivity(translate('status.inspecting')),
            onDone: (frame) => {
              if (keep(frame) === false) return
              setThread(current => (current !== null && current.id === sentThreadId ? frame.thread : current))
              setLive('')
              setActivity('')
            },
            onFailed: (message) => {
              setError(message)
              setLive('')
              setActivity('')
              // Give the text back so a failed request is never a lost prompt.
              restoreDraft()
              restoreAttachments()
            },
          }, controller.signal)
        } catch (cause) {
          const aborted = cause instanceof Error && cause.name === 'AbortError'
          if (!aborted) {
            setError(failureText(cause, translate))
            restoreDraft()
            restoreAttachments()
          }
          // A stopped answer still lands on the Host as a partial message; give
          // the writer a moment to finish before re-reading it.
          globalThis.setTimeout(() => {
            call({ op: 'getThread', threadId: sentThreadId })
              .then(data => {
                if (data.thread === undefined) return
                setThread(current => (current !== null && current.id === sentThreadId ? data.thread : current))
              })
              .catch(() => {})
          }, aborted ? 600 : 0)
        } finally {
          abortRef.current = null
          setStreaming(false)
          setLive('')
          setActivity('')
        }
      }, [translate, updateAttachmentQueue])

      /**
       * Send one prompt into the visible thread.
       * @param rawText - prompt text.
       * @param options - draft handling for quick actions that do not use the composer.
       */
      const submitText = useCallback(async (rawText, options = {}) => {
        if (thread === null || streaming) return
        if ((thread.provider ?? '') === '' || (thread.model ?? '') === '') {
          setError(translate('header.pickModel'))
          return
        }
        const text = String(rawText ?? '').trim()
        // A send can fire from the button, Enter, or a quick action while a
        // picked/pasted batch is still being encoded. Wait for that batch, then
        // read the queue through its ref so the merged attachments are the ones
        // that travel rather than an earlier render snapshot.
        await attachmentWorkRef.current
        const queue = attachmentQueueRef.current
        if (text === '' && queue.length === 0) return
        const outgoing = []
        for (const item of queue) {
          const wire = toWireAttachment(item)
          if (wire === null) {
            setError(translate('attach.empty', { name: item.name ?? 'attachment' }))
            return
          }
          outgoing.push(wire)
        }
        // Clear the dock as soon as the payload is built: the turn has started
        // and the working line is already up, so lingering chips read as a
        // second copy of a message that is no longer waiting to be sent. A
        // failure before acceptance restores them through sentAttachments.
        const sentAttachments = queue.slice()
        if (outgoing.length > 0) {
          const sentIds = new Set(sentAttachments.map(item => item.id))
          updateAttachmentQueue(current => current.filter(item => sentIds.has(item.id) === false))
        }
        if (options.clearDraft !== false) {
          setDraft('')
          resizeComposer(textareaRef.current, '')
        }
        await runTurn({
          op: 'send',
          threadId: thread.id,
          text: text === '' ? 'See the attached files.' : text,
          sessionId,
          activeSessionId: getActiveSessionId?.(),
          ...(outgoing.length > 0 ? { attachments: outgoing } : {}),
        }, {
          sentThreadId: thread.id,
          text,
          restoreDraft: options.restoreDraft !== false,
          clearAttachments: outgoing.length > 0,
          restoreAttachments: outgoing.length > 0,
          sentAttachments,
        })
      }, [getActiveSessionId, resizeComposer, runTurn, sessionId, streaming, thread, translate, updateAttachmentQueue])

      /** Send the composer draft. */
      const onSend = useCallback(() => { void submitText(draft) }, [draft, submitText])

      /** Ask for a one-click project and session status report. */
      const onQuickStatus = useCallback(() => {
        void submitText(translate('quick.statusPrompt'), { clearDraft: false, restoreDraft: false })
      }, [submitText, translate])

      /** Start, or retry, the opening project briefing for a fresh thread. */
      const onOnboard = useCallback(() => {
        if (thread === null || streaming || busy !== '') return
        void runTurn({ op: 'onboarding', threadId: thread.id, sessionId, activeSessionId: getActiveSessionId?.() }, {
          sentThreadId: thread.id,
          restoreDraft: false,
        })
      }, [busy, getActiveSessionId, runTurn, sessionId, streaming, thread])

      /** Remember that this mount has seen a populated thread. */
      useEffect(() => {
        if (thread === null) return
        if (Array.isArray(thread.messages) && thread.messages.length > 0) sawMessagesRef.current = true
      }, [thread])

      /**
       * A workspace thread that opens empty onboards itself once.
       *
       * The ref keeps a failed or cleared thread from looping the automatic
       * request; the empty-state button is the explicit retry after that.
       */
      useEffect(() => {
        if (loading || streaming || thread === null) return
        if (ui.mode !== 'workspace' || thread.mode !== 'workspace') return
        if (Array.isArray(thread.messages) === false || thread.messages.length > 0) return
        if (sawMessagesRef.current || hasSelection === false || busy !== '') return
        if (onboardedRef.current === thread.id) return
        onboardedRef.current = thread.id
        void runTurn({ op: 'onboarding', threadId: thread.id, sessionId, activeSessionId: getActiveSessionId?.() }, {
          sentThreadId: thread.id,
          restoreDraft: false,
        })
      }, [busy, getActiveSessionId, hasSelection, loading, runTurn, sessionId, streaming, thread, ui.mode])

      /** Re-run the last prompt, dropping the answer it replaces. */
      const onRegenerate = useCallback(async () => {
        if (thread === null || streaming) return
        await runTurn({ op: 'regenerate', threadId: thread.id, sessionId, activeSessionId: getActiveSessionId?.() }, {
          sentThreadId: thread.id,
          restoreDraft: false,
        })
      }, [getActiveSessionId, runTurn, sessionId, streaming, thread])

      /** The error banner's Retry: re-run the failed prompt in place. */
      const onRetry = useCallback(() => {
        if (thread === null) {
          void bootstrap()
          return
        }
        void onRegenerate()
      }, [bootstrap, onRegenerate, thread])

      const onStop = useCallback(() => {
        abortRef.current?.abort()
      }, [])

      /** Summarize and reset the current thread, after an explicit confirmation. */
      const onCompact = useCallback(async () => {
        if (thread === null || busy !== '') return
        setConfirmCompact(false)
        setBusy('compact')
        setError('')
        try {
          const data = await call({ op: 'compact', threadId: thread.id })
          if (data.thread !== undefined) setThread(data.thread)
          await refreshBoot(data.thread)
          setSummaryOpen(false)
          setNote(translate('note.compacted'))
        } catch (cause) {
          setError(failureText(cause, translate))
        } finally {
          setBusy('')
        }
      }, [busy, refreshBoot, thread, translate])

      /** Empty the visible thread, keeping its workspace, pane state and model. */
      const onClearThread = useCallback(async () => {
        if (thread === null || busy !== '') return
        setConfirmClear(false)
        setBusy('clear')
        setError('')
        try {
          const data = await call({ op: 'thread.clear', threadId: thread.id })
          if (data.thread !== undefined) setThread(data.thread)
          await refreshBoot(data.thread)
          setSummaryOpen(false)
          setNote(translate('note.cleared'))
        } catch (cause) {
          setError(failureText(cause, translate))
        } finally {
          setBusy('')
        }
      }, [busy, refreshBoot, thread, translate])

      /** Create a fresh Idea thread and show it. */
      const onNewIdea = useCallback(async () => {
        if (busy !== '') return
        setBusy('new')
        setError('')
        try {
          const data = await call({ op: 'createIdea' })
          setPresentation({ mode: 'idea', drawerOpen: true, activeIdeaId: data.thread.id })
          await refreshBoot(data.thread)
          setThread(data.thread)
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setBusy('')
        }
      }, [busy, refreshBoot, setPresentation])

      /** Switch the visible Idea thread. */
      const onPickIdea = useCallback((id) => {
        setPresentation({ activeIdeaId: id })
        setPendingDeleteId('')
      }, [setPresentation])

      /** Persist a renamed thread. */
      const onCommitRename = useCallback(async () => {
        const id = editingId
        const title = editingTitle.trim()
        if (id === '' || title === '' || commitRenameRef.current === id) return
        commitRenameRef.current = id
        setEditingId('')
        try {
          const data = await call({ op: 'renameThread', threadId: id, title })
          if (thread !== null && thread.id === id) setThread(data.thread)
          await refreshBoot()
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          commitRenameRef.current = ''
        }
      }, [editingId, editingTitle, refreshBoot, thread])

      /** Delete an Idea thread. */
      const onDelete = useCallback(async (id) => {
        setPendingDeleteId('')
        try {
          const data = await call({ op: 'deleteThread', threadId: id })
          const remaining = data.ideaThreads ?? []
          const nextId = remaining[0]?.id ?? ''
          setPresentation({ activeIdeaId: nextId })
          setBoot(previous => previous === null ? previous : { ...previous, ideaThreads: remaining })
          if (thread !== null && thread.id === id) setThread(null)
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      }, [setPresentation, thread])

      /** Slug suggested for a new project folder, mirroring the Host normalizer. */
      const onOpenProjectForm = useCallback(() => {
        const raw = String(thread?.title ?? '').trim().toLowerCase()
        const slug = raw
          .replace(/[^a-z0-9._-]+/g, '-')
          .replace(/^[-._]+|[-._]+$/g, '')
          .slice(0, 60)
        setProjectForm({
          parent: boot?.paths?.projectsRoot ?? '',
          name: slug === '' || slug === '.' || slug === '..' ? 'new-project' : slug,
        })
        setPromoteMenu(false)
        setError('')
      }, [boot, thread])

      /** Create a project folder, register it, and carry the Idea thread into it. */
      const onCreateProject = useCallback(async () => {
        if (thread === null || projectForm === null || creatingProject) return
        setCreatingProject(true)
        setError('')
        try {
          const data = await call({
            op: 'createWorkspace',
            threadId: thread.id,
            parent: projectForm.parent,
            name: projectForm.name,
          })
          if (data.ok === false) {
            setError(data.error ?? 'could not create the workspace')
            return
          }
          setProjectForm(null)
          setBoot(previous => previous === null ? previous : {
            ...previous,
            workspace: data.workspace === undefined
              ? previous.workspace
              : { key: data.workspace.path, path: data.workspace.path, name: data.workspace.title },
            workspaceThread: data.thread ?? previous.workspaceThread,
            ideaThreads: data.ideaThreads ?? previous.ideaThreads,
          })
          setPresentation({ mode: 'workspace' })
          setThread(data.thread ?? null)
          setNote(translate('note.workspaceCreated'))
          // Opening the fresh session is best-effort: the workspace is already
          // registered, so the left sidebar can always open it.
          if (data.workspace?.id !== undefined && data.workspace?.id !== null) {
            try {
              await openWorkspace(data.workspace.id)
            } catch {
              /* the workspace exists even when the client cannot navigate to it */
            }
          }
        } catch (cause) {
          setError(failureText(cause, translate))
        } finally {
          setCreatingProject(false)
        }
      }, [boot, creatingProject, openWorkspace, projectForm, setPresentation, thread, translate])

      /** Summarize the Idea thread and inject it into the workspace thread. */
      const onPromote = useCallback(async () => {
        setPromoteMenu(false)
        if (thread === null || busy !== '') return
        setBusy('promote')
        setError('')
        try {
          const data = await call({ op: 'promote', threadId: thread.id, sessionId })
          if (data.ok === false) {
            setError(data.error ?? 'promotion failed')
            return
          }
          setBoot(previous => previous === null ? previous : {
            ...previous,
            workspace: data.workspace ?? previous.workspace,
            workspaceThread: data.thread ?? previous.workspaceThread,
            ideaThreads: data.ideaThreads ?? previous.ideaThreads,
          })
          setPresentation({ mode: 'workspace' })
          setThread(data.thread ?? null)
          setNote(translate('note.promoted'))
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setBusy('')
        }
      }, [busy, sessionId, setPresentation, thread, translate])

      /** Write text to the clipboard, reporting whether it worked. */
      const copyText = useCallback(async (text) => {
        const clipboard = globalThis.navigator?.clipboard
        if (clipboard?.writeText === undefined) return false
        try {
          await clipboard.writeText(text)
          return true
        } catch {
          return false
        }
      }, [])

      /** Copy the whole assistant reply from the action bar. */
      const onCopy = useCallback((messageId, text) => {
        void copyText(text).then((copiedOk) => {
          if (copiedOk === false) return
          setCopiedId(messageId)
          globalThis.setTimeout(() => setCopiedId(current => (current === messageId ? '' : current)), 1400)
        })
      }, [copyText])

      /** Copy one fenced block, leaving the message action bar untouched. */
      const onCopyBlock = useCallback((blockKey, text) => {
        void copyText(text).then((copiedOk) => {
          if (copiedOk === false) return
          setCopiedBlockKey(blockKey)
          globalThis.setTimeout(() => setCopiedBlockKey(current => (current === blockKey ? '' : current)), 1400)
        })
      }, [copyText])

      /** Open one image attachment in the panel lightbox. */
      const onPreview = useCallback((attachment) => {
        if (attachment?.isImage !== true) return
        const dataUrl = typeof attachment.dataUrl === 'string' ? attachment.dataUrl : ''
        if (dataUrl === '') return
        setPreviewImage({
          name: typeof attachment.name === 'string' && attachment.name !== '' ? attachment.name : 'attachment',
          dataUrl,
        })
      }, [])

      /** Scroll the transcript back to its newest row. */
      const onJumpToLatest = useCallback(() => {
        const node = scrollRef.current
        if (node === null || node === undefined) return
        node.scrollTop = node.scrollHeight
        setShowJumpToLatest(false)
      }, [])

      /**
       * Open the inline approval step for one Prompt card.
       *
       * Nothing reaches the worker session until the user approves, so a stray
       * click on a card cannot dispatch a prompt by itself.
       */
      const onAskSend = useCallback((blockKey, text, target) => {
        if (sendingRef.current !== '') return
        setPendingSend({ blockKey, text, target })
        setError('')
        setNote('')
      }, [])

      /** Dismiss the inline approval without sending anything. */
      const onCancelSend = useCallback(() => setPendingSend(null), [])

      /** Let a sent Prompt card be sent again after its sent state clears. */
      const onSendAgain = useCallback((blockKey) => {
        setSentBlocks((current) => {
          if (current[blockKey] === undefined) return current
          const next = { ...current }
          delete next[blockKey]
          return next
        })
      }, [])

      /**
       * Send an approved Prompt card to the worker session.
       *
       * `dispatch_prompt` resolves the active worker session for the workspace,
       * or creates one when no session is active, and reports the Session it
       * actually used so the card can name the destination.
       */
      const onConfirmSend = useCallback(async (blockKey, text, target) => {
        if (sendingRef.current !== '') return
        const workspaceId = boot?.workspace?.path
        if (typeof workspaceId !== 'string' || workspaceId === '') {
          setError(translate('error.noWorkspace'))
          return
        }
        sendingRef.current = blockKey
        setSendingBlock(blockKey)
        setPendingSend({ blockKey, text, target })
        setError('')
        setNote('')
        try {
          const data = await call({
            op: 'dispatch_prompt',
            workspaceId,
            promptText: text,
            target,
            sessionId,
            activeSessionId: getActiveSessionId?.(),
          })
          if (data.ok === false) throw new Error(data.error ?? 'the prompt was not accepted')
          const title = typeof data.sessionTitle === 'string' && data.sessionTitle !== ''
            ? data.sessionTitle
            : translate('send.activeFallback')
          setSentBlocks(current => ({ ...current, [blockKey]: { title, sessionId: data.sessionId ?? '', target } }))
          setPendingSend(null)
          setNote(translate('note.sentPrompt', { title }))
          // The pushed prompt changes the worker's context reading.
          void bootstrap()
        } catch (cause) {
          setError(failureText(cause, translate))
        } finally {
          sendingRef.current = ''
          setSendingBlock('')
        }
      }, [boot?.workspace?.path, bootstrap, getActiveSessionId, sessionId, translate])

      /**
       * Dispatch one orchestrator reply to the workspace worker.
       *
       * The Host decides whether the prompt can stay in the current session or
       * needs a fresh context window; a drafted prompt block is sent alone, so
       * the worker receives the instruction without the surrounding commentary.
       */
      const onDispatch = useCallback(async (messageId, text, attachments) => {
        if (sessionId === undefined || sessionId === '' || dispatchingId !== '') return
        setDispatchingId(messageId)
        setError('')
        setNote('')
        try {
          const data = await call({
            op: 'dispatch',
            sessionId,
            activeSessionId: getActiveSessionId?.(),
            text: draftedPrompt(text),
            ...(Array.isArray(attachments) && attachments.length > 0
              ? { attachments: attachments.map(toDispatchAttachment) }
              : {}),
          })
          if (data.ok === false) throw new Error(data.error ?? 'the prompt was not accepted')
          setDispatchedId(messageId)
          const percent = typeof data.contextPercent === 'number' ? data.contextPercent : null
          const params = percent === null ? {} : { percent }
          setNote(data.routedTo === 'new'
            ? translate(percent === null ? 'note.dispatchedNewPlain' : 'note.dispatchedNew', params)
            : translate(percent === null ? 'note.dispatchedPlain' : 'note.dispatched', params))
          // The pushed prompt grows the worker's context; refresh the reading.
          void bootstrap()
          globalThis.setTimeout(() => setDispatchedId(''), 2000)
        } catch (cause) {
          setError(failureText(cause, translate))
        } finally {
          setDispatchingId('')
        }
      }, [bootstrap, dispatchingId, getActiveSessionId, sessionId, translate])

      const onComposerKeyDown = useCallback((event) => {
        if (event.key !== 'Enter' || event.shiftKey) return
        if (event.nativeEvent?.isComposing === true) return
        event.preventDefault()
        void onSend()
      }, [onSend])

      const workspaceName = boot?.workspace?.name
        ?? thread?.workspaceName
        ?? (thread?.workspacePath ? thread.workspacePath.split('/').filter(Boolean).pop() : undefined)

      const messages = thread?.messages ?? []
      const canSend = hasSelection && streaming === false && loading === false
      const lastAssistantId = [...messages].reverse().find(message => message.role === 'assistant')?.id
      const contextPercent = typeof boot?.contextPercent === 'number'
        ? boot.contextPercent
        : typeof boot?.sessionContext?.percent === 'number' ? boot.sessionContext.percent : null
      // The handoff forwards the files the user attached for the work being
      // discussed, which belong to the latest user message rather than to the
      // assistant reply the button sits under.
      const handoffAttachments = [...messages].reverse()
        .find(message => message.role === 'user' && Array.isArray(message.attachments) && message.attachments.length > 0)
        ?.attachments ?? []
      const dispatchTitle = contextPercent === null
        ? translate('action.dispatchHint')
        : translate('action.dispatchHintCtx', { percent: contextPercent })
      // Prompt-card dispatch state: the confirmation names the worker Session
      // the panel is docked in, and the sent state keeps a stray second click
      // from repeating the dispatch until "Send again" clears it.
      const promptSend = {
        enabled: ui.mode === 'workspace'
          && boot?.workspace != null
          && typeof sessionId === 'string'
          && sessionId !== '',
        pending: pendingSend,
        sendingBlock,
        sentBlocks,
        activeSessionTitle: boot?.worker?.title ?? translate('send.activeFallback'),
        onAsk: onAskSend,
        onConfirm: onConfirmSend,
        onCancel: onCancelSend,
        onAgain: onSendAgain,
      }
      const railCollapsed = railAuto || ui.railOpen === false
      const canCreateWorkspace = projectForm !== null && projectForm.name.trim() !== '' && projectForm.parent.trim() !== ''

      /** Mode switch, docked in the composer's utility bar. */
      const modeSwitch = h('div', { className: 'orch-seg', role: 'group', 'aria-label': translate('tab.title') },
        h('button', {
          type: 'button',
          className: 'orch-seg-btn',
          'data-active': ui.mode === 'workspace' ? 'true' : 'false',
          'aria-pressed': ui.mode === 'workspace',
          onClick: () => setPresentation({ mode: 'workspace' }),
        }, translate('mode.workspace')),
        h('button', {
          type: 'button',
          className: 'orch-seg-btn',
          'data-active': ui.mode === 'idea' ? 'true' : 'false',
          'aria-pressed': ui.mode === 'idea',
          onClick: () => setPresentation({ mode: 'idea' }),
        }, translate('mode.idea')))

      const currentEffort = thread?.effort ?? ''
      const effortSection = effortInfo === null
        ? null
        : h('div', { className: 'orch-effort', role: 'group', 'aria-label': translate('effort.label') },
          h('div', { className: 'orch-model-group' }, translate('effort.label')),
          h('div', { className: 'orch-effort-options' },
            h('button', {
              type: 'button',
              className: 'orch-effort-option',
              'data-active': currentEffort === '' ? 'true' : 'false',
              'aria-pressed': currentEffort === '',
              'data-tip': translate('effort.default'),
              disabled: busy === 'model',
              onClick: () => { void onEffortChange('') },
            }, translate('effort.default')),
            effortInfo.efforts.map(option => {
              const id = option.id
              const key = EFFORT_LABEL_KEYS[id]
              const label = key === undefined
                ? (typeof option.name === 'string' && option.name !== '' ? option.name : id)
                : translate(key)
              const active = currentEffort === id
              const tip = typeof option.description === 'string' && option.description !== ''
                ? option.description
                : label
              return h('button', {
                key: id,
                type: 'button',
                className: 'orch-effort-option',
                'data-active': active ? 'true' : 'false',
                'aria-pressed': active,
                'data-tip': tip,
                disabled: busy === 'model',
                onClick: () => { void onEffortChange(id) },
              }, label)
            })))

      /**
       * Model picker: a compact trigger with an upward popover, matching the
       * Promote and overflow menus instead of a native select.
       */
      const modelSelect = h('span', { className: 'orch-model-anchor', ref: modelRef },
        h('button', {
          type: 'button',
          className: 'orch-model-trigger',
          'aria-haspopup': 'menu',
          'aria-expanded': modelMenu,
          'aria-label': translate('header.model'),
          title: translate('header.model'),
          disabled: models.length === 0 || thread === null || busy === 'model',
          onClick: () => {
            setPromoteMenu(false)
            setOverflowMenu(false)
            setModelMenu(value => !value)
          },
        },
        h('span', { className: 'orch-model-label' }, currentModelLabel ?? translate('header.model')),
        h(Chevron)),
        modelMenu
          ? h('div', { className: 'orch-model-menu', role: 'menu', 'aria-label': translate('header.model') },
            models.length === 0
              ? h('div', { className: 'orch-model-group' }, translate('header.noModels'))
              : models.map(group => h(React.Fragment, { key: group.id },
                h('div', { className: 'orch-model-group' }, group.name ?? group.id),
                (group.models ?? []).map(entry => h('button', {
                  key: `${group.id}/${entry.id}`,
                  type: 'button',
                  role: 'menuitemradio',
                  className: 'orch-model-row',
                  'data-active': group.id === thread?.provider && entry.id === thread?.model ? 'true' : 'false',
                  'aria-checked': group.id === thread?.provider && entry.id === thread?.model,
                  onClick: () => { void onModelChange(group.id, entry.id) },
                },
                h('span', { className: 'orch-model-check' },
                  group.id === thread?.provider && entry.id === thread?.model ? h(MiniIcon, { name: 'check' }) : null),
                h('span', { className: 'orch-model-name' }, entry.name ?? entry.id))))),
            effortSection)
          : null)

      const railRow = (entry) => h('div', {
        key: entry.id,
        className: 'orch-rail-row',
        'data-active': thread !== null && thread.id === entry.id ? 'true' : 'false',
        'data-confirm': pendingDeleteId === entry.id ? 'true' : 'false',
        role: 'listitem',
      },
      editingId === entry.id
        ? h('input', {
          className: 'orch-rename',
          value: editingTitle,
          autoFocus: true,
          'aria-label': translate('action.rename'),
          onChange: event => setEditingTitle(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') { event.preventDefault(); void onCommitRename() }
            else if (event.key === 'Escape') { event.preventDefault(); setEditingId('') }
          },
          onBlur: () => { void onCommitRename() },
        })
        : h('button', {
          type: 'button',
          className: 'orch-rail-row-title',
          title: entry.title,
          onClick: () => onPickIdea(entry.id),
        }, entry.title),
      editingId === entry.id
        ? null
        : h('span', { className: 'orch-row-meta' }, String(entry.messageCount ?? 0)),
      h('span', { className: 'orch-rail-row-actions' },
        pendingDeleteId === entry.id
          ? h(React.Fragment, null,
            h('button', {
              type: 'button',
              className: 'orch-icon-btn',
              title: translate('action.confirmDelete'),
              'aria-label': translate('action.confirmDelete'),
              'data-tone': 'danger',
              onClick: (event) => { event.stopPropagation(); void onDelete(entry.id) },
            }, h(MiniIcon, { name: 'check' })),
            h('button', {
              type: 'button',
              className: 'orch-icon-btn',
              title: translate('action.cancel'),
              'aria-label': translate('action.cancel'),
              onClick: (event) => { event.stopPropagation(); setPendingDeleteId('') },
            }, h(MiniIcon, { name: 'close' })))
          : h(React.Fragment, null,
            h('button', {
              type: 'button',
              className: 'orch-icon-btn',
              title: translate('action.rename'),
              'aria-label': translate('action.rename'),
              onClick: (event) => {
                event.stopPropagation()
                commitRenameRef.current = ''
                setPendingDeleteId('')
                setEditingTitle(entry.title)
                setEditingId(entry.id)
              },
            }, h(MiniIcon, { name: 'pencil' })),
            h('button', {
              type: 'button',
              className: 'orch-icon-btn',
              title: translate('action.delete'),
              'aria-label': translate('action.delete'),
              onClick: (event) => {
                event.stopPropagation()
                setPendingDeleteId(entry.id)
              },
            }, h(MiniIcon, { name: 'bin' })))))

      const rail = h('aside', {
        className: 'orch-rail',
        'data-collapsed': railCollapsed ? 'true' : 'false',
        'aria-label': translate('rail.title'),
      },
      railCollapsed
        ? h(React.Fragment, null,
          h('div', { className: 'orch-rail-head' },
            h('button', {
              type: 'button',
              className: 'orch-icon-btn',
              title: translate('action.newIdea'),
              'aria-label': translate('action.newIdea'),
              disabled: busy !== '',
              onClick: onNewIdea,
            }, h(MiniIcon, { name: 'plus' })),
            h('button', {
              type: 'button',
              className: 'orch-icon-btn',
              title: railAuto ? translate('rail.narrow') : translate('rail.show'),
              'aria-label': railAuto ? translate('rail.narrow') : translate('rail.show'),
              'aria-expanded': false,
              disabled: railAuto,
              onClick: () => setPresentation({ railOpen: true }),
            }, h(MiniIcon, { name: 'chevronLeft' }))),
          h('div', { className: 'orch-rail-open' },
            h('span', { className: 'orch-rail-vertical' }, translate('rail.title'))))
        : h(React.Fragment, null,
          h('div', { className: 'orch-rail-head' },
            h('span', { className: 'orch-rail-title' }, translate('rail.title')),
            h('button', {
              type: 'button',
              className: 'orch-icon-btn',
              title: translate('action.newIdea'),
              'aria-label': translate('action.newIdea'),
              disabled: busy !== '',
              onClick: onNewIdea,
            }, h(MiniIcon, { name: 'plus' })),
            h('button', {
              type: 'button',
              className: 'orch-icon-btn',
              title: translate('rail.hide'),
              'aria-label': translate('rail.hide'),
              'aria-expanded': true,
              onClick: () => setPresentation({ railOpen: false }),
            }, h(MiniIcon, { name: 'chevronRight' }))),
          h('div', { className: 'orch-rail-list', role: 'list' },
            ideaThreads.length === 0
              ? h('div', { className: 'orch-rail-empty' }, translate('rail.empty'))
              : ideaThreads.map(railRow))))

      const promoteMenuView = h(React.Fragment, null,
          h('button', {
            type: 'button',
            className: 'orch-menu-row',
            role: 'menuitem',
            disabled: boot?.workspace === null || boot?.workspace === undefined || thread === null || busy !== '',
            onClick: () => { void onPromote() },
          },
          h('strong', null, translate('promote.append')),
          h('span', null, boot?.workspace?.name ?? translate('promote.noWorkspace'))),
          h('button', {
            type: 'button',
            className: 'orch-menu-row',
            role: 'menuitem',
            disabled: thread === null || busy !== '',
            onClick: onOpenProjectForm,
          },
          h('strong', null, translate('promote.create')),
          h('span', null, translate('promote.createHint'))))

      const projectTarget = projectForm === null
        ? ''
        : `${projectForm.parent.replace(/[\\/]+$/, '')}/${projectForm.name.trim()}`

      const projectFormView = projectForm === null
        ? null
        : h('div', { className: 'orch-project', role: 'group', 'aria-label': translate('promote.create') },
          h('div', { className: 'orch-project-row' },
            h('label', { className: 'orch-project-label', htmlFor: 'orch-project-parent' }, translate('project.parent')),
            h('input', {
              id: 'orch-project-parent',
              value: projectForm.parent,
              disabled: creatingProject,
              onChange: event => setProjectForm(current => current === null ? current : { ...current, parent: event.target.value }),
            })),
          h('div', { className: 'orch-project-row' },
            h('label', { className: 'orch-project-label', htmlFor: 'orch-project-name' }, translate('project.name')),
            h('input', {
              id: 'orch-project-name',
              value: projectForm.name,
              disabled: creatingProject,
              onChange: event => setProjectForm(current => current === null ? current : { ...current, name: event.target.value }),
              onKeyDown: (event) => {
                if (event.key === 'Enter') { event.preventDefault(); void onCreateProject() }
              },
            })),
          h('div', { className: 'orch-project-row' },
            h('span', { className: 'orch-project-label' }, translate('project.target')),
            h('span', { className: 'orch-project-target' }, projectTarget)),
          h('div', { className: 'orch-project-row' },
            h('button', {
              type: 'button',
              className: 'orch-btn',
              'data-tone': 'accent',
              disabled: canCreateWorkspace === false || creatingProject,
              onClick: onCreateProject,
            }, creatingProject ? translate('project.creating') : translate('project.create')),
            h('button', {
              type: 'button',
              className: 'orch-btn',
              disabled: creatingProject,
              onClick: () => setProjectForm(null),
            }, translate('project.cancel'))))

      const summaryBanner = typeof thread?.summary === 'string' && thread.summary.trim() !== ''
        ? h('div', { className: 'orch-summary' },
          h('div', { className: 'orch-summary-head' },
            h('span', null, translate('summary.title')),
            h('span', { className: 'orch-spacer', style: { flex: '1 1 auto' } }),
            h('button', {
              type: 'button',
              className: 'orch-link',
              onClick: () => setSummaryOpen(value => !value),
            }, summaryOpen ? translate('summary.hide') : translate('summary.show'))),
          summaryOpen ? h('div', { className: 'orch-summary-body' }, thread.summary) : null)
        : null

      const statusItems = [
        error === ''
          ? null
          : h('div', { className: 'orch-error', role: 'alert' },
            h('span', { className: 'orch-error-text' },
              `${translate('error.prefix')}: ${error}`),
            h('button', {
              type: 'button',
              className: 'orch-btn',
              onClick: onRetry,
            }, translate('error.retry'))),
        projectFormView,
        confirmClear
          ? h('div', { className: 'orch-confirm', role: 'group' },
            h('span', { className: 'orch-confirm-text' }, translate('confirm.clear')),
            h('button', {
              type: 'button',
              className: 'orch-btn',
              'data-tone': 'danger',
              disabled: busy === 'clear',
              onClick: onClearThread,
            }, busy === 'clear' ? translate('action.clearing') : translate('action.clear')),
            h('button', {
              type: 'button',
              className: 'orch-btn',
              onClick: () => setConfirmClear(false),
            }, translate('action.cancel')))
          : null,
        confirmCompact
          ? h('div', { className: 'orch-confirm', role: 'group' },
            h('span', { className: 'orch-confirm-text' }, translate('confirm.compact')),
            h('button', {
              type: 'button',
              className: 'orch-btn',
              'data-tone': 'danger',
              onClick: onCompact,
            }, busy === 'compact' ? translate('action.compactBusy') : translate('action.confirmCompact')),
            h('button', {
              type: 'button',
              className: 'orch-btn',
              onClick: () => setConfirmCompact(false),
            }, translate('action.cancel')))
          : null,
        note === '' ? null : h('div', { className: 'orch-note', role: 'status' }, note),
      ].filter(item => item !== null && item !== undefined)

      const status = statusItems.length === 0
        ? null
        : h('div', { className: 'orch-status' }, ...statusItems)

      const body = h('div', {
        className: 'orch-thread',
        ref: scrollRef,
        'aria-busy': streaming && liveThreadId === (thread?.id ?? ''),
      },
        summaryBanner,
        loading && thread === null
          ? h('div', { className: 'orch-empty' }, '…')
          : messages.length === 0 && live === ''
            ? h('div', { className: 'orch-empty' },
              h('span', null, ui.mode === 'idea' ? translate('empty.idea') : translate('empty.workspace')),
              ui.mode === 'workspace' && thread !== null
                ? h('span', null, translate('empty.onboard'))
                : null,
              ui.mode === 'workspace' && thread !== null
                ? h('button', {
                  type: 'button',
                  className: 'orch-send',
                  disabled: canSend === false || streaming,
                  onClick: onOnboard,
                }, translate('action.onboard'))
                : null,
              ui.mode === 'idea' && ideaThreads.length === 0
                ? h('button', {
                  type: 'button',
                  className: 'orch-send',
                  disabled: busy !== '',
                  onClick: onNewIdea,
                }, translate('action.newIdea'))
                : null)
            : messages.map(message => h(MessageRow, {
              key: message.id,
              message,
              translate,
              copied: copiedId === message.id,
              copiedBlockKey,
              isLastAssistant: message.id === lastAssistantId,
              regenerating: streaming,
              onRegenerate,
              canDispatch: ui.mode === 'workspace' && sessionId !== undefined && sessionId !== '',
              dispatching: dispatchingId === message.id,
              dispatched: dispatchedId === message.id,
              dispatchTitle,
              handoffAttachments,
              send: promptSend,
              onPreview,
              onCopy,
              onCopyBlock,
              onDispatch,
            })),
        live !== '' && liveThreadId === (thread?.id ?? '')
          ? h('div', { className: 'orch-msg', 'data-role': 'assistant' },
            h('div', {
              className: 'orch-bubble',
              'data-streaming': 'true',
              role: 'status',
              'aria-live': 'polite',
            }, live))
          : null,
        streaming
          ? h('div', {
            className: 'orch-activity',
            role: 'status',
            'aria-live': 'polite',
            'aria-busy': 'true',
            'data-running': 'true',
          },
          h('span', { className: 'orch-spinner orch-spinner--sm', 'aria-hidden': 'true' }),
          h('span', null, activity !== '' ? activity : translate('status.working')))
          : null)

      const quickChip = ui.mode === 'workspace' && thread !== null
        ? h('button', {
          type: 'button',
          className: 'orch-chip',
          disabled: canSend === false,
          title: translate('quick.statusPrompt'),
          onClick: onQuickStatus,
        },
        h(MiniIcon, { name: 'pulse' }),
        translate('quick.status'))
        : null

      /** Promote dropdown: trigger in the utility bar, panel above it. */
      const promoteControl = ui.mode === 'idea'
        ? h('span', { className: 'orch-menu-anchor' },
          h('button', {
            type: 'button',
            className: 'orch-btn',
            'data-tone': 'accent',
            'aria-haspopup': 'menu',
            'aria-expanded': promoteMenu,
            disabled: thread === null || busy !== '' || streaming,
            title: translate('action.promote'),
            onClick: () => {
              setOverflowMenu(false)
              setPromoteMenu(value => !value)
            },
          }, busy === 'promote' ? translate('action.promoteBusy') : translate('action.promote')),
          promoteMenu ? h('div', { className: 'orch-menu', role: 'menu' }, promoteMenuView) : null)
        : null

      /** Thread actions that should not spend horizontal space. */
      const overflowControl = h('span', { className: 'orch-menu-anchor' },
        h('button', {
          type: 'button',
          className: 'orch-icon-btn',
          'aria-haspopup': 'menu',
          'aria-expanded': overflowMenu,
          'aria-label': translate('action.more'),
          title: translate('action.more'),
          onClick: () => {
            setPromoteMenu(false)
            setOverflowMenu(value => !value)
          },
        }, h(MiniIcon, { name: 'more' })),
        overflowMenu
          ? h('div', { className: 'orch-menu', role: 'menu' },
            h('button', {
              type: 'button',
              role: 'menuitem',
              className: 'orch-menu-row',
              disabled: thread === null || busy !== '' || streaming || messages.length === 0,
              onClick: () => {
                setOverflowMenu(false)
                setConfirmCompact(true)
              },
            },
            h('strong', null, translate('action.compact')),
            h('span', null, translate('compact.hint'))),
            h('button', {
              type: 'button',
              role: 'menuitem',
              className: 'orch-menu-row',
              disabled: thread === null || busy !== '' || streaming || messages.length === 0,
              onClick: () => {
                setOverflowMenu(false)
                setConfirmClear(true)
              },
            },
            h('strong', null, translate('action.clear')),
            h('span', null, translate('clear.hint'))))
          : null)

      const utilityBar = h('div', { className: 'orch-util' },
        h('div', { className: 'orch-util-left' }, modeSwitch, quickChip),
        h('div', { className: 'orch-util-right' }, promoteControl, overflowControl))

      const footerIndicator = ui.mode === 'idea'
        ? translate('footer.idea')
        : workspaceName ?? translate('header.noWorkspace')
      const footerContext = ui.mode === 'workspace' && contextPercent !== null
        ? translate('footer.context', { percent: contextPercent })
        : null

      /**
       * Read picked files, then reset the input so the same file can be re-picked.
       *
       * The reset waits for every read to finish: clearing the input earlier
       * can release the browser File handles of files that have not been opened
       * yet, which is how a large second screenshot ends up as empty bytes.
       */
      const onFilesPicked = (event) => {
        const target = event?.target
        void queueFiles(target?.files).finally(() => {
          if (target !== undefined) target.value = ''
        })
      }

      const attachmentPreparing = preparingAttachments === 0
        ? null
        : h('div', {
          className: 'orch-attach-preparing',
          role: 'status',
          'aria-live': 'polite',
        },
        h('span', { className: 'orch-spinner orch-spinner--sm', 'aria-hidden': 'true' }),
        translate('attach.preparing'))

      const attachmentStrip = attachmentQueue.length === 0
        ? null
        : h('div', { className: 'orch-attach', role: 'list', 'aria-label': translate('action.attach') },
          attachmentQueue.map(item => h(AttachmentChip, {
            key: item.id,
            attachment: item,
            translate,
            onPreview,
            onRemove: removeAttachment,
          })))

      const attachButton = h('button', {
        type: 'button',
        className: 'orch-icon-btn orch-attach-open',
        'data-tip': translate('action.attach'),
        'aria-label': translate('action.attach'),
        disabled: thread === null,
        onClick: () => fileRef.current?.click(),
      }, h(MiniIcon, { name: 'plus', size: 14 }))

      const fileInput = h('input', {
        ref: fileRef,
        type: 'file',
        multiple: true,
        tabIndex: -1,
        'aria-hidden': 'true',
        style: { display: 'none' },
        onChange: onFilesPicked,
      })

      const composerFooter = h('div', { className: 'orch-foot' },
        attachButton,
        fileInput,
        h('span', { className: 'orch-foot-context', title: boot?.workspace?.path ?? '' },
          h('span', { className: 'orch-foot-dot', 'data-mode': ui.mode }),
          footerIndicator,
          footerContext === null
            ? null
            : h('span', { className: 'orch-foot-sep', 'aria-hidden': 'true' }, '·'),
          footerContext === null
            ? null
            : h('span', {
              className: 'orch-foot-meta',
              title: `Session · ${footerContext}`,
            }, footerContext)),
        h('div', { className: 'orch-foot-actions' },
          hasSelection === false && models.length > 0
            ? h('span', { className: 'orch-hint' }, translate('header.pickModel'))
            : null,
          modelSelect,
          streaming
            ? h('button', {
              type: 'button',
              className: 'orch-stop',
              ref: stopRef,
              onClick: onStop,
            }, translate('action.stop'))
            : h('button', {
              type: 'button',
              className: 'orch-send',
              ref: sendRef,
              'data-preparing': preparingAttachments > 0 ? 'true' : undefined,
              disabled: canSend === false
                || preparingAttachments > 0
                || (draft.trim() === '' && attachmentQueue.length === 0),
              onClick: onSend,
            }, preparingAttachments > 0 ? translate('attach.preparingShort') : translate('action.send'))))

      const composer = h('div', {
        className: 'orch-composer',
        'data-dragging': dragging ? 'true' : 'false',
        'data-attention': composerAttention ? 'true' : 'false',
        onDragOver: (event) => {
          if (event?.dataTransfer === undefined) return
          event.preventDefault()
          setDragging(true)
        },
        onDragLeave: () => setDragging(false),
        onDrop: (event) => {
          event?.preventDefault?.()
          setDragging(false)
          if (event?.dataTransfer?.files !== undefined) void queueFiles(event.dataTransfer.files)
        },
        onPaste: (event) => {
          const files = event?.clipboardData?.files
          if (files === undefined || files.length === 0) return
          event.preventDefault()
          void queueFiles(files)
        },
      },
        status,
        utilityBar,
        attachmentPreparing,
        attachmentStrip,
        h('textarea', {
          ref: textareaRef,
          className: 'orch-input',
          value: draft,
          placeholder: ui.mode === 'idea' ? translate('placeholder.idea') : translate('placeholder.workspace'),
          'aria-label': ui.mode === 'idea' ? translate('placeholder.idea') : translate('placeholder.workspace'),
          disabled: thread === null,
          onChange: event => {
            const value = event.target.value
            textareaRef.current = event.target
            resizeComposer(event.target, value)
            setDraft(value)
            clearComposerAttention()
          },
          onKeyDown: onComposerKeyDown,
        }),
        composerFooter)

      const jumpToLatest = showJumpToLatest
        ? h('button', {
          type: 'button',
          className: 'orch-jump',
          'data-tip': translate('action.jumpToLatest'),
          'aria-label': translate('action.jumpToLatest'),
          onClick: onJumpToLatest,
        }, h(MiniIcon, { name: 'chevronDown', size: 14 }))
        : null

      const transcriptColumn = h('div', { className: 'orch-transcript' }, body, jumpToLatest)
      const mainColumn = h('div', { className: 'orch-main' }, transcriptColumn, composer)

      const previewOverlay = previewImage === null
        ? null
        : h('div', {
          className: 'orch-lightbox',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': translate('attach.preview'),
          onClick: (event) => {
            if (event?.target === event?.currentTarget) setPreviewImage(null)
          },
        },
        h('div', { className: 'orch-lightbox-panel' },
          h('div', { className: 'orch-lightbox-head' },
            h('span', { className: 'orch-lightbox-name' }, previewImage.name),
            h('button', {
              type: 'button',
              className: 'orch-icon-btn orch-lightbox-close',
              title: translate('attach.closePreview'),
              'aria-label': translate('attach.closePreview'),
              onClick: () => setPreviewImage(null),
            }, h(MiniIcon, { name: 'close', size: 14 }))),
          h('img', {
            className: 'orch-lightbox-image',
            src: previewImage.dataUrl,
            alt: previewImage.name,
          })))

      const tooltipView = tooltip === null
        ? null
        : h('div', {
          className: 'orch-tooltip',
          role: 'tooltip',
          style: { left: `${tooltip.x}px`, top: `${tooltip.y}px` },
        }, tooltip.text)

      return h('div', {
        className: 'orch-root',
        ref: rootRef,
        onMouseOver: onTooltipOver,
        onMouseOut: onTooltipOut,
      },
      h('style', null, CSS),
      h('div', { className: 'orch-split' }, mainColumn, ui.mode === 'idea' ? rail : null),
      previewOverlay,
      tooltipView)
    }

    /** The tab chip's content. */
    function TabTitle() {
      return h('span', {
        style: { display: 'inline-flex', alignItems: 'center', gap: '5px' },
      }, h(Glyph, { size: 14 }), h('span', null, 'Orchestrator'))
    }

    /**
     * Register the tab type, its body and its chip title.
     * @param ctx - Client root context.
     */
    function apply(ctx) {
      const translate = ctx.locale.bind(NS)
      /**
       * Open a Workspace through the shipped navigator, when the profile mounts it.
       * @param workspaceId - the Workspace to open.
       * @returns the navigator's promise.
       */
      const openWorkspace = (workspaceId) => {
        const service = ctx.get('uiWorkspace')
        if (service === undefined || typeof service.openWorkspace !== 'function') {
          return Promise.reject(new Error('the workspace navigator is unavailable'))
        }
        return service.openWorkspace(workspaceId)
      }
      /**
       * Read the Session the right sidebar currently renders.
       * @returns the on-screen Session id, or undefined before the first bind.
       */
      const getActiveSessionId = () => {
        const service = ctx.get('sidebarRight')
        try {
          return service?.mounted?.getSnapshot?.()
        } catch {
          return undefined
        }
      }
      /** Bumped whenever an explicit close wins over an in-flight restore. */
      let paneGeneration = 0

      /** Read the persisted pane state for one Session's workspace. */
      const readPaneState = async (sessionId) => {
        try {
          const data = await call({ op: 'workspaceState', sessionId })
          return data?.ok === true ? data : null
        } catch {
          return null
        }
      }

      /** The Orchestrator tab open in one Session, if any. */
      const findPaneTab = (service, sessionId) => {
        try {
          const tabs = service?.openTabs?.getSnapshot?.() ?? []
          return Array.isArray(tabs)
            ? tabs.find(tab => tab.sessionId === sessionId && tab.kind === TAB_KIND)
            : undefined
        } catch {
          return undefined
        }
      }

      /**
       * Align the right pane with the workspace recorded for this Session.
       *
       * The persisted map is the authority: a workspace seen for the first time
       * is closed, one the user opened is restored. An explicit close bumps the
       * generation, so a restore that was already in flight cannot reopen it.
       * @param sessionId - the Session now on screen.
       */
      const syncPane = async (sessionId) => {
        const service = ctx.get('sidebarRight')
        if (service === undefined) return
        const generation = paneGeneration += 1
        const state = await readPaneState(sessionId)
        if (generation !== paneGeneration || state === null) return
        const before = findPaneTab(service, sessionId)
        if (state.open === true) {
          if (before === undefined) {
            try {
              service.openTab(TAB_KIND, { revealIfOpened: false })
            } catch {
              /* the layout may still be adopting this Session */
            }
          }
          return
        }
        const target = findPaneTab(service, sessionId) ?? before
        if (target !== undefined) {
          try {
            service.close(target.tabId)
          } catch {
            /* the tab is already gone */
          }
        }
      }

      /**
       * Record that the pane is open for one Session's workspace.
       * @param sessionId - the Session whose workspace should stay open.
       */
      const markPaneOpen = (sessionId) => {
        if (typeof sessionId !== 'string' || sessionId === '') return
        paneGeneration += 1
        void call({ op: 'workspaceOpen', sessionId, open: true }).catch(() => {})
      }

      const dictionaries = [[ 'en', EN ], [ 'zh', ZH ]]
      for (const [locale, dictionary] of dictionaries) {
        ctx.effect(() => ctx.locale.register(NS, locale, dictionary), `orchestrator: ${locale} dictionary`)
      }

      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: TAB_ID,
        kind: TAB_KIND,
        title: () => translate('tab.title'),
        guide: [{
          id: 'orchestrator',
          order: 30,
          title: () => translate('tab.title'),
          description: () => translate('tab.description'),
          icon: Glyph,
        }],
      }), 'orchestrator: tab type')

      ctx.effect(() => {
        const observable = ctx.get('sidebarRight')?.mounted
        if (observable === undefined || typeof observable.subscribe !== 'function') return () => {}
        const run = () => {
          let sessionId
          try {
            sessionId = observable.getSnapshot?.()
          } catch {
            sessionId = undefined
          }
          if (typeof sessionId === 'string' && sessionId !== '') void syncPane(sessionId)
        }
        const unsubscribe = observable.subscribe(run)
        run()
        return () => {
          if (typeof unsubscribe === 'function') unsubscribe()
        }
      }, 'orchestrator: workspace pane state')

      ctx.effect(() => {
        const service = ctx.get('sidebarRight')
        if (service === undefined || typeof service.registerCloseHandler !== 'function') return () => {}
        // Only an explicit close or replacement runs this; collapsing the
        // column and switching Sessions deliberately do not.
        return service.registerCloseHandler(TAB_KIND, (sessionId) => {
          paneGeneration += 1
          void call({ op: 'workspaceOpen', sessionId, open: false }).catch(() => {})
        })
      }, 'orchestrator: explicit close')

      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: TAB_ID,
        locale: NS,
        inject: sessionId => ({ sessionId, translate, openWorkspace, getActiveSessionId, markPaneOpen }),
      }, OrchestratorPanel)), 'orchestrator: tab body')

      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: TAB_ID,
        locale: NS,
      }, TabTitle)), 'orchestrator: tab title')
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'],
      apply,
    }
  },
})
