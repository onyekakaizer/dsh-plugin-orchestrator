/**
 * Browser half of the Orchestrator bundle.
 *
 * Registers one right-Sidebar tab type and draws the whole panel inside it:
 * the header (title, Workspace/Idea switch, model picker), the workspace badge,
 * the Idea-mode drawer, the transcript, and the composer.
 *
 * The panel needs a Host for two things the browser cannot do — calling the
 * configured model and storing threads — so it talks to the bundle's own Host
 * half over the private `/orchestrator` route the Host registers. Dispatching a
 * reply into the worker session needs no Host code: it goes through the shipped
 * `ctx.remote.session.prompt` Remote.
 *
 * Only `react` and the Client services below are loaded; no Harness Client
 * package is imported, so nothing here breaks when those packages change.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-orchestrator',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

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

    /* ------------------------------------------------------------ copy -- */

    const EN = {
      'tab.title': 'Orchestrator',
      'tab.description': 'Project thread for this workspace',
      'mode.workspace': 'Workspace',
      'mode.idea': 'Idea',
      'header.model': 'Select model',
      'header.pickModel': 'Pick a model to start',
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
      'action.dispatchHint': 'Sends the drafted prompt block, or the whole reply when there is none',
      'action.copied': 'Copied!',
      'action.dispatch': 'Send to left session',
      'action.dispatchBusy': 'Sending…',
      'action.dispatchDone': 'Sent',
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
      'action.dispatchHint': '优先发送代码块中的草拟提示词，没有代码块时发送整条回复',
      'action.copied': '已复制！',
      'action.dispatch': '发送到左侧会话',
      'action.dispatchBusy': '发送中…',
      'action.dispatchDone': '已发送',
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
.orch-root { display:flex; flex-direction:column; min-height:0; height:100%; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); font-size:var(--dsh-content-font-size-secondary, 13px); line-height:1.5; }
.orch-root * { box-sizing:border-box; }
.orch-head { flex:0 0 auto; display:flex; flex-direction:column; gap:8px; padding:10px 12px 8px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.orch-head-row { display:flex; align-items:center; flex-wrap:wrap; row-gap:6px; gap:8px; min-width:0; }
.orch-title { font-weight:600; font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.orch-seg { display:flex; gap:2px; padding:2px; border-radius:999px; background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l1); flex:0 0 auto; }
.orch-seg-btn { appearance:none; border:1px solid transparent; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:12px; line-height:1; padding:4px 10px; border-radius:999px; cursor:pointer; }
.orch-seg-btn:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-seg-btn[data-active="true"] { background:var(--dsw-alias-bg-layer-1); border-color:var(--dsw-alias-border-l2); color:var(--dsw-alias-label-primary); font-weight:600; }
.orch-spacer { flex:1 1 auto; }
.orch-icon-btn { appearance:none; border:1px solid transparent; background:transparent; color:var(--dsw-alias-menu-icon); width:28px; height:28px; border-radius:8px; display:inline-flex; align-items:center; justify-content:center; cursor:pointer; padding:0; flex:0 0 auto; }
.orch-icon-btn:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-icon-btn[data-active="true"] { background:var(--dsw-alias-interactive-bg-active); color:var(--dsw-alias-label-primary); }
.orch-sub { display:flex; align-items:center; flex-wrap:wrap; row-gap:6px; gap:6px; min-width:0; }
.orch-badge { display:inline-flex; align-items:center; gap:5px; min-width:0; max-width:100%; padding:2px 8px; border-radius:999px; background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); font-size:11px; }
.orch-badge strong { color:var(--dsw-alias-label-primary); font-weight:500; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.orch-btn { appearance:none; font:inherit; font-size:11px; line-height:1; padding:5px 9px; border-radius:8px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); cursor:pointer; white-space:nowrap; }
.orch-btn:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-btn:disabled { opacity:.55; cursor:default; }
.orch-btn[data-tone="accent"] { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); background:transparent; }
.orch-btn[data-tone="accent"]:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover-accent); }
.orch-btn[data-tone="danger"] { border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); background:transparent; }
.orch-select { appearance:none; font:inherit; font-size:12px; padding:5px 22px 5px 8px; border-radius:8px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); min-width:96px; max-width:170px; cursor:pointer; }
.orch-select:disabled { opacity:.6; cursor:default; }
.orch-select-wrap { position:relative; display:inline-flex; align-items:center; flex:0 0 auto; }
.orch-select-wrap svg { position:absolute; right:6px; pointer-events:none; color:var(--dsw-alias-menu-icon); }
.orch-drawer { flex:0 0 auto; max-height:38%; overflow:auto; border-bottom:1px solid var(--dsw-alias-border-l1); padding:6px 0; }
.orch-drawer-head { display:flex; align-items:center; gap:6px; padding:0 10px 6px; }
.orch-drawer-label { font-size:11px; text-transform:uppercase; letter-spacing:.05em; color:var(--dsw-alias-label-tertiary); flex:1 1 auto; }
.orch-row { display:flex; align-items:center; gap:6px; padding:5px 10px; cursor:pointer; min-width:0; }
.orch-row:hover { background:var(--dsw-alias-interactive-bg-hover); }
.orch-row[data-active="true"] { background:var(--dsw-alias-interactive-bg-active); }
.orch-row-title { flex:1 1 auto; min-width:0; font:inherit; font-size:12px; text-align:left; color:var(--dsw-alias-label-primary); background:transparent; border:0; padding:0; cursor:pointer; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.orch-row-title:hover { color:var(--dsw-alias-brand-primary); }
.orch-row-meta { font-size:10px; color:var(--dsw-alias-label-tertiary); white-space:nowrap; }
.orch-row-actions { display:flex; gap:2px; flex:0 0 auto; }
.orch-rename { flex:1 1 auto; min-width:0; font:inherit; font-size:12px; padding:3px 6px; border-radius:6px; border:1px solid var(--dsw-alias-brand-primary); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); }
.orch-empty-drawer { padding:4px 12px 6px; font-size:11px; color:var(--dsw-alias-label-tertiary); }
.orch-thread { flex:1 1 auto; min-height:0; overflow-y:auto; overflow-x:hidden; padding:10px 0 4px; scrollbar-color:var(--dsw-alias-scrollbar-bg-l1) transparent; }
.orch-msg { display:flex; flex-direction:column; gap:5px; padding:6px 12px; }
.orch-msg[data-role="user"] { align-items:flex-end; }
.orch-msg[data-role="assistant"] { align-items:flex-start; }
.orch-bubble { min-width:0; padding:9px 12px; border-radius:14px; white-space:pre-wrap; overflow-wrap:anywhere; font-size:var(--dsh-content-font-size, 14px); line-height:1.5; }
.orch-msg[data-role="user"] .orch-bubble { align-self:flex-end; margin-left:auto; max-width:82%; background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l1); border-bottom-right-radius:5px; }
.orch-msg[data-role="assistant"] .orch-bubble { align-self:flex-start; margin-right:auto; max-width:88%; background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l1); border-bottom-left-radius:5px; }
body[data-ds-dark-theme] .orch-msg[data-role="assistant"] .orch-bubble { border-color:var(--dsw-alias-border-l2-darkmode-thin); }
.orch-text { display:block; }
.orch-code { position:relative; margin:8px 0 0; }
.orch-code:first-child { margin-top:0; }
.orch-code pre { margin:0; padding:8px 34px 8px 10px; border-radius:8px; max-width:100%; overflow-x:auto; white-space:pre; background:var(--dsw-alias-markdown-code-block); border:1px solid var(--dsw-alias-border-l1); font-family:var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size:var(--dsh-code-font-size, 11px); line-height:1.55; }
.orch-code pre code { font:inherit; color:inherit; background:transparent; padding:0; }
.orch-code-copy { position:absolute; top:6px; right:6px; width:24px; height:24px; display:inline-flex; align-items:center; justify-content:center; padding:0; border-radius:6px; cursor:pointer; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); opacity:0; transition:opacity .12s ease, background .12s ease, color .12s ease; }
.orch-code:hover .orch-code-copy, .orch-code:focus-within .orch-code-copy, .orch-code-copy:focus-visible { opacity:1; }
.orch-code-copy:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.orch-code-copy:active { background:var(--dsw-alias-interactive-bg-active); }
.orch-code-copy:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.orch-code-copy[data-state="done"] { opacity:1; border-color:var(--dsw-alias-state-success-primary); color:var(--dsw-alias-state-success-primary); }
@media (hover: none), (pointer: coarse) { .orch-code-copy { opacity:1; } }
@media (prefers-reduced-motion: reduce) { .orch-code-copy { transition:none; } }
.orch-bubble[data-streaming="true"]::after { content:''; display:inline-block; width:6px; height:13px; margin-left:2px; vertical-align:-2px; background:var(--dsw-alias-brand-primary); animation:orch-blink 1s steps(2,start) infinite; }
@keyframes orch-blink { 0%,50% { opacity:1 } 50.01%,100% { opacity:0 } }
@media (prefers-reduced-motion: reduce) { .orch-bubble[data-streaming="true"]::after { animation:none } }
.orch-meta { display:flex; align-items:center; flex-wrap:wrap; gap:6px; padding:0 2px; font-size:11px; color:var(--dsw-alias-label-tertiary); }
@media (hover: hover) and (pointer: fine) {
  .orch-meta { opacity:0; transition:opacity .12s ease; }
  .orch-msg:hover .orch-meta, .orch-msg:focus-within .orch-meta { opacity:1; }
}
@media (prefers-reduced-motion: reduce) { .orch-meta { transition:none } }
.orch-meta-model { font-size:10px; color:var(--dsw-alias-label-tertiary); }
.orch-action { appearance:none; display:inline-flex; align-items:center; gap:4px; font:inherit; font-size:11px; line-height:1; padding:4px 10px; border-radius:6px; cursor:pointer; white-space:nowrap; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); transition:background .12s ease, border-color .12s ease, color .12s ease; }
.orch-action:hover:not(:disabled):not([data-state="done"]) { background:var(--dsw-alias-interactive-bg-hover); border-color:var(--dsw-alias-border-l2); color:var(--dsw-alias-label-primary); }
.orch-action:active:not(:disabled):not([data-state="done"]) { background:var(--dsw-alias-interactive-bg-active); border-color:var(--dsw-alias-border-l2); color:var(--dsw-alias-label-primary); }
.orch-action:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.orch-action:disabled { opacity:.55; cursor:default; }
.orch-action[data-tone="accent"] { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); background:var(--dsw-alias-bg-layer-1); }
.orch-action[data-tone="accent"]:hover:not(:disabled):not([data-state="done"]) { background:var(--dsw-alias-interactive-bg-hover-accent); border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); }
.orch-action[data-state="done"] { border-color:var(--dsw-alias-state-success-primary); color:var(--dsw-alias-state-success-primary); cursor:default; }
.orch-activity { display:flex; align-items:center; gap:6px; padding:2px 14px 0; font-size:11px; color:var(--dsw-alias-label-tertiary); }
.orch-activity-dot { width:6px; height:6px; border-radius:50%; background:var(--dsw-alias-brand-primary); }
@media (prefers-reduced-motion: no-preference) { .orch-activity-dot { animation:orch-pulse 1.2s ease-in-out infinite; } }
@keyframes orch-pulse { 0%,100% { opacity:.35 } 50% { opacity:1 } }
.orch-link { appearance:none; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:10px; padding:0; cursor:pointer; text-decoration:underline; text-underline-offset:2px; }
.orch-link:hover { color:var(--dsw-alias-brand-primary); }
.orch-link:disabled { color:var(--dsw-alias-label-tertiary); cursor:default; text-decoration:none; }
.orch-stopped { color:var(--dsw-alias-state-warn-primary); }
.orch-summary { margin:8px 12px; padding:8px 10px; border:1px dashed var(--dsw-alias-border-l2); border-radius:10px; background:var(--dsw-alias-bg-layer-2); }
.orch-summary-head { display:flex; align-items:center; gap:6px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.orch-summary-body { margin-top:6px; font-size:12px; color:var(--dsw-alias-label-secondary); white-space:pre-wrap; overflow-wrap:anywhere; }
.orch-empty { display:flex; flex-direction:column; align-items:center; gap:12px; padding:24px 18px; color:var(--dsw-alias-label-tertiary); font-size:12px; text-align:center; }
.orch-status { flex:0 0 auto; display:flex; flex-direction:column; gap:6px; padding:8px 12px 0; }
.orch-status:empty { display:none; }
.orch-error { display:flex; align-items:flex-start; gap:8px; padding:7px 10px; border-radius:9px; border:1px solid var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); background:var(--dsw-alias-bg-layer-1); font-size:12px; }
.orch-error-text { flex:1 1 auto; min-width:0; overflow-wrap:anywhere; }
.orch-note { padding:6px 10px; border-radius:9px; border:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-layer-2); font-size:11px; }
.orch-confirm { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:7px 10px; border-radius:9px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-2); font-size:11px; color:var(--dsw-alias-label-secondary); }
.orch-confirm-text { flex:1 1 140px; min-width:0; }
.orch-composer { flex:0 0 auto; padding:8px 12px 10px; border-top:1px solid var(--dsw-alias-border-l1); display:flex; flex-direction:column; gap:6px; }
.orch-input { width:100%; min-height:58px; max-height:150px; resize:vertical; font:inherit; font-size:13px; line-height:1.5; padding:8px 10px; border-radius:10px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); }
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

    /**
     * Send text into a worker Session through the shipped Session Remote.
     * @param remote - the Client Remote service.
     * @param sessionId - target Session.
     * @param text - prompt text.
     */
    async function dispatchToSession(remote, sessionId, text) {
      const namespace = remote?.session
      const prompt = namespace?.prompt
      if (namespace === undefined || typeof prompt !== 'function') {
        const error = new Error('the session prompt bridge is unavailable')
        error.kind = 'session'
        throw error
      }
      const result = await prompt.call(namespace, {
        requestId: makeId(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      })
      if (result?.ok !== true) throw new Error(result?.error?.message ?? 'prompt rejected')
    }

    /* ------------------------------------------------- presentation -- */

    /** Read the persisted presentation state. */
    function readUi() {
      try {
        const parsed = JSON.parse(globalThis.localStorage?.getItem(UI_KEY) ?? '{}')
        return {
          mode: parsed?.mode === 'idea' ? 'idea' : 'workspace',
          drawerOpen: parsed?.drawerOpen !== false,
          activeIdeaId: typeof parsed?.activeIdeaId === 'string' ? parsed.activeIdeaId : '',
        }
      } catch {
        return { mode: 'workspace', drawerOpen: true, activeIdeaId: '' }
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
     * the message action bar keeps copying the whole reply.
     * @param text - the message body.
     * @param options - message identity, the copied-block key, the copy handler and copy strings.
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
          children.push(h('div', { key: `t${index++}`, className: 'orch-text' }, before))
        }
        const code = match[2].replace(/\n$/, '')
        const blockKey = `${options.messageId}#${index}`
        const copiedBlock = options.copiedKey === blockKey
        children.push(h('div', { key: `c${index++}`, className: 'orch-code' },
          h('button', {
            type: 'button',
            className: 'orch-code-copy',
            'data-state': copiedBlock ? 'done' : undefined,
            title: copiedBlock ? options.translate('action.copied') : options.translate('action.copyCode'),
            'aria-label': copiedBlock ? options.translate('action.copied') : options.translate('action.copyCode'),
            onClick: () => options.onCopy(blockKey, code),
          }, h(MiniIcon, { name: copiedBlock ? 'check' : 'copy' })),
          h('pre', { 'data-language': match[1].trim() || undefined }, h('code', null, code))))
        cursor = match.index + match[0].length
      }
      const tail = text.slice(cursor)
      if (tail !== '') children.push(h('div', { key: `t${index++}`, className: 'orch-text' }, tail))
      if (children.length === 0) children.push(h('div', { key: 't0', className: 'orch-text' }, text))
      return children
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
      }
      return h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', 'aria-hidden': true },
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
        dispatching, dispatched, copied, canDispatch,
      } = props
      return h('div', { className: 'orch-msg', 'data-role': message.role },
        h('div', { className: 'orch-bubble', 'data-streaming': 'false' }, renderBody(message.text, {
          messageId: message.id,
          copiedKey: copiedBlockKey,
          onCopy: onCopyBlock,
          translate,
        })),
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
            'aria-label': copied ? translate('action.copied') : translate('action.copy'),
            'data-state': copied ? 'done' : undefined,
            onClick: () => onCopy(message.id, message.text),
          },
          h(MiniIcon, { name: copied ? 'check' : 'copy' }),
          copied ? translate('action.copied') : translate('action.copy')),
          message.role === 'assistant' && canDispatch
            ? h('button', {
              type: 'button',
              className: 'orch-action',
              'data-tone': 'accent',
              'data-state': dispatched ? 'done' : undefined,
              'aria-label': translate('action.dispatch'),
              title: translate('action.dispatchHint'),
              disabled: dispatching,
              onClick: () => onDispatch(message.id, message.text),
            },
            h(MiniIcon, { name: dispatched ? 'check' : 'arrow' }),
            dispatching
              ? translate('action.dispatchBusy')
              : dispatched ? translate('action.dispatchDone') : translate('action.dispatch'))
            : null))
    }

    /**
     * The whole panel.
     * @param props - framework-injected `sessionId`, copy, and the Host bridge.
     */
    function OrchestratorPanel(props) {
      const { sessionId, translate } = props
      const remote = props.remote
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
      const [copiedId, setCopiedId] = useState('')
      const [copiedBlockKey, setCopiedBlockKey] = useState('')
      const [dispatchingId, setDispatchingId] = useState('')
      const [dispatchedId, setDispatchedId] = useState('')
      const [editingId, setEditingId] = useState('')
      const [editingTitle, setEditingTitle] = useState('')
      const [pendingDeleteId, setPendingDeleteId] = useState('')
      const [summaryOpen, setSummaryOpen] = useState(false)
      const abortRef = useRef(null)
      const scrollRef = useRef(null)
      const commitRenameRef = useRef('')
      const sendRef = useRef(null)
      const stopRef = useRef(null)
      const focusStopRef = useRef(false)

      const setPresentation = useCallback((patch) => {
        writeUi(patch)
        setUi(current => ({ ...current, ...patch }))
      }, [])

      const ideaThreads = boot?.ideaThreads ?? []
      const workspaceThread = boot?.workspaceThread ?? null
      const models = boot?.models ?? []

      /** Load the workspace thread and Idea-mode inventory. */
      const bootstrap = useCallback(async () => {
        setLoading(true)
        setError('')
        try {
          const data = await call({ op: 'bootstrap', sessionId })
          setBoot({
            workspace: data.workspace ?? null,
            workspaceThread: data.workspaceThread ?? null,
            ideaThreads: data.ideaThreads ?? [],
            models: data.models ?? [],
            defaults: data.defaults ?? { provider: '', model: '' },
            limits: data.limits ?? {},
          })
          return data
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
          return null
        } finally {
          setLoading(false)
        }
      }, [sessionId])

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

      /** Keep the transcript pinned to its newest row. */
      useEffect(() => {
        const node = scrollRef.current
        if (node === null) return
        node.scrollTop = node.scrollHeight
      }, [thread, live, liveThreadId])

      /** A pending compaction confirmation never follows the user to another thread. */
      useEffect(() => {
        setConfirmCompact(false)
      }, [thread?.id, ui.mode])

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
        })
        return data
      }, [sessionId])

      const modelValue = thread === null ? '' : `${thread.provider ?? ''}\u0000${thread.model ?? ''}`

      const modelOptions = useMemo(() => {
        const groups = []
        let known = false
        for (const provider of models) {
          const options = []
          for (const model of provider.models ?? []) {
            const value = `${provider.id}\u0000${model.id}`
            if (value === modelValue) known = true
            options.push(h('option', { key: `${provider.id}/${model.id}`, value }, model.name ?? model.id))
          }
          groups.push(h('optgroup', { key: provider.id, label: provider.name ?? provider.id }, options))
        }
        // A saved selection can outlive its catalog entry; keep it visible and selectable.
        if (!known && modelValue !== '' && modelValue !== '\u0000') {
          const [provider, model] = modelValue.split('\u0000')
          groups.unshift(h('optgroup', { key: '__current', label: provider }, h('option', { value: modelValue },
            model)))
        }
        return groups
      }, [modelValue, models])

      /** Apply one selection from the model picker. */
      const onModelChange = useCallback(async (event) => {
        const raw = event.target.value
        if (raw === '' || thread === null) return
        const [provider, model] = raw.split('\u0000')
        setBusy('model')
        try {
          const data = await call({ op: 'setModel', threadId: thread.id, provider, model })
          setThread(previous => (previous === null ? previous : { ...previous, provider, model }))
          setBoot(previous => {
            if (previous === null) return previous
            return {
              ...previous,
              workspaceThread: previous.workspaceThread !== null && previous.workspaceThread.id === thread.id
                ? { ...previous.workspaceThread, provider, model }
                : previous.workspaceThread,
            }
          })
          if (data.thread?.mode === 'idea') {
            setBoot(previous => previous === null ? previous : {
              ...previous,
              ideaThreads: previous.ideaThreads.map(entry => entry.id === thread.id ? { ...entry, provider, model } : entry),
            })
          }
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setBusy('')
        }
      }, [thread])

      /** Send the drafted prompt and stream the answer into the thread that sent it. */
      const onSend = useCallback(async () => {
        if (thread === null || streaming) return
        if ((thread.provider ?? '') === '' || (thread.model ?? '') === '') {
          setError(translate('header.pickModel'))
          return
        }
        const text = draft.trim()
        if (text === '') return
        const sentThreadId = thread.id
        focusStopRef.current = typeof document !== 'undefined' && document.activeElement === sendRef.current
        setDraft('')
        setError('')
        setNote('')
        setLive('')
        setLiveThreadId(sentThreadId)
        setStreaming(true)
        const controller = new globalThis.AbortController()
        abortRef.current = controller
        /** Apply a frame only while the thread that opened the stream is still the one addressed. */
        const keep = (frame) => frame !== undefined && frame.thread !== undefined && frame.thread.id === sentThreadId
        try {
          await stream({ op: 'send', threadId: sentThreadId, text, sessionId }, {
            onAccepted: (frame) => {
              if (keep(frame) === false) return
              setThread(current => (current !== null && current.id === sentThreadId ? frame.thread : current))
            },
            onDelta: (chunk) => setLive(current => current + chunk),
            onTool: (frame) => setActivity(typeof frame.label === 'string' && frame.label !== '' ? frame.label : frame.name),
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
              setDraft(current => (current === '' ? text : current))
            },
          }, controller.signal)
        } catch (cause) {
          const aborted = cause instanceof Error && cause.name === 'AbortError'
          if (!aborted) {
            setError(failureText(cause, translate))
            setDraft(current => (current === '' ? text : current))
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
      }, [draft, sessionId, streaming, thread, translate])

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

      /** Summarize the Idea thread and inject it into the workspace thread. */
      const onPromote = useCallback(async () => {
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

      /** Dispatch one orchestrator reply into the on-screen worker session. */
      const onDispatch = useCallback(async (messageId, text) => {
        if (sessionId === undefined || sessionId === '' || dispatchingId !== '') return
        setDispatchingId(messageId)
        setError('')
        setNote('')
        try {
          // A drafted prompt block is the instruction; the prose around it is
          // commentary for the user and would only dilute the worker prompt.
          await dispatchToSession(remote, sessionId, draftedPrompt(text))
          setDispatchedId(messageId)
          setNote(translate('note.dispatched'))
          globalThis.setTimeout(() => setDispatchedId(''), 2000)
        } catch (cause) {
          setError(failureText(cause, translate))
        } finally {
          setDispatchingId('')
        }
      }, [dispatchingId, remote, sessionId, translate])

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
      const hasSelection = modelValue !== '' && modelValue !== '\u0000'
      const canSend = hasSelection && streaming === false && loading === false

      const header = h('div', { className: 'orch-head' },
        h('div', { className: 'orch-head-row' },
          h(Glyph),
          h('span', { className: 'orch-title' }, translate('tab.title')),
          h('div', { className: 'orch-seg', role: 'group', 'aria-label': translate('tab.title') },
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
            }, translate('mode.idea'))),
          h('span', { className: 'orch-spacer' }),
          ui.mode === 'idea'
            ? h('button', {
              type: 'button',
              className: 'orch-icon-btn',
              'data-active': ui.drawerOpen ? 'true' : 'false',
              title: ui.drawerOpen ? translate('action.drawerHide') : translate('action.drawer'),
              'aria-label': ui.drawerOpen ? translate('action.drawerHide') : translate('action.drawer'),
              'aria-expanded': ui.drawerOpen,
              onClick: () => setPresentation({ drawerOpen: !ui.drawerOpen }),
            }, h(MiniIcon, { name: 'drawer' }))
            : null),
        h('div', { className: 'orch-sub' },
          h('span', { className: 'orch-badge', title: boot?.workspace?.path ?? '' },
            h('span', null, `${translate('header.workspaceBadge')}:`),
            h('strong', null, workspaceName ?? translate('header.noWorkspace'))),
          h('span', { className: 'orch-spacer' }),
          h('span', { className: 'orch-select-wrap' },
            h('select', {
              className: 'orch-select',
              value: modelValue,
              disabled: models.length === 0 || thread === null || busy === 'model',
              title: translate('header.model'),
              'aria-label': translate('header.model'),
              onChange: onModelChange,
            },
            hasSelection ? null : h('option', { value: '' },
              models.length === 0 ? translate('header.noModels') : translate('header.model')),
            modelOptions),
            h(Chevron)),
          h('button', {
            type: 'button',
            className: 'orch-btn',
            disabled: thread === null || busy !== '' || streaming || messages.length === 0,
            title: translate('action.compact'),
            onClick: () => setConfirmCompact(true),
          }, busy === 'compact' ? translate('action.compactBusy') : translate('action.compact')),
          ui.mode === 'idea'
            ? h('button', {
              type: 'button',
              className: 'orch-btn',
              'data-tone': 'accent',
              disabled: thread === null || busy !== '' || streaming || boot?.workspace === null,
              title: translate('action.promote'),
              onClick: onPromote,
            }, busy === 'promote' ? translate('action.promoteBusy') : translate('action.promote'))
            : null))

      const drawer = ui.mode === 'idea' && ui.drawerOpen
        ? h('div', { className: 'orch-drawer', role: 'list', 'aria-label': translate('mode.idea') },
          h('div', { className: 'orch-drawer-head' },
            h('span', { className: 'orch-drawer-label' }, translate('mode.idea')),
            h('button', { type: 'button', className: 'orch-btn', disabled: busy !== '', onClick: onNewIdea },
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
                h(MiniIcon, { name: 'plus' }), translate('action.newIdea')))),
          ideaThreads.length === 0
            ? h('div', { className: 'orch-empty-drawer' }, translate('empty.drawer'))
            : ideaThreads.map(entry => h('div', {
              key: entry.id,
              className: 'orch-row',
              'data-active': thread !== null && thread.id === entry.id ? 'true' : 'false',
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
                className: 'orch-row-title',
                title: entry.title,
                onClick: () => onPickIdea(entry.id),
              }, entry.title),
            editingId === entry.id
              ? null
              : h('span', { className: 'orch-row-meta' }, String(entry.messageCount ?? 0)),
            h('span', { className: 'orch-row-actions' },
              pendingDeleteId === entry.id
                ? h(React.Fragment, null,
                  h('button', {
                    type: 'button',
                    className: 'orch-btn',
                    'data-tone': 'danger',
                    onClick: (event) => { event.stopPropagation(); void onDelete(entry.id) },
                  }, translate('action.confirmDelete')),
                  h('button', {
                    type: 'button',
                    className: 'orch-btn',
                    onClick: (event) => { event.stopPropagation(); setPendingDeleteId('') },
                  }, translate('action.cancel')))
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
                  }, h(MiniIcon, { name: 'bin' })))))))
        : null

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

      const status = h('div', { className: 'orch-status' },
        error === ''
          ? null
          : h('div', { className: 'orch-error', role: 'alert' },
            h('span', { className: 'orch-error-text' },
              `${translate('error.prefix')}: ${error}`),
            h('button', {
              type: 'button',
              className: 'orch-btn',
              onClick: () => { void bootstrap() },
            }, translate('error.retry'))),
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
        note === '' ? null : h('div', { className: 'orch-note', role: 'status' }, note))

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
              canDispatch: ui.mode === 'workspace' && sessionId !== undefined && sessionId !== '',
              dispatching: dispatchingId === message.id,
              dispatched: dispatchedId === message.id,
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
        streaming && activity !== ''
          ? h('div', { className: 'orch-activity', role: 'status', 'aria-live': 'polite' },
            h('span', { className: 'orch-activity-dot' }),
            h('span', null, activity))
          : null)

      const composer = h('div', { className: 'orch-composer' },
        h('textarea', {
          className: 'orch-input',
          value: draft,
          placeholder: ui.mode === 'idea' ? translate('placeholder.idea') : translate('placeholder.workspace'),
          'aria-label': ui.mode === 'idea' ? translate('placeholder.idea') : translate('placeholder.workspace'),
          disabled: thread === null,
          onChange: event => setDraft(event.target.value),
          onKeyDown: onComposerKeyDown,
        }),
        h('div', { className: 'orch-composer-row' },
          h('span', { className: 'orch-hint' },
            hasSelection === false && models.length > 0 ? translate('header.pickModel') : ''),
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
              disabled: canSend === false || draft.trim() === '',
              onClick: onSend,
            }, translate('action.send'))))

      return h('div', { className: 'orch-root' },
        h('style', null, CSS),
        header,
        drawer,
        status,
        body,
        composer)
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

      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: TAB_ID,
        locale: NS,
        inject: sessionId => ({ sessionId, translate, remote: ctx.remote }),
      }, OrchestratorPanel)), 'orchestrator: tab body')

      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: TAB_ID,
        locale: NS,
      }, TabTitle)), 'orchestrator: tab title')
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'remote'],
      apply,
    }
  },
})
