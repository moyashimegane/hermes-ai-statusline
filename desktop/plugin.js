/**
 * ai-statusline — Claude Code / Codex plan windows and the focused session's facts, as chips in the
 * app's bottom status bar (left cluster, after the workspace item):
 *
 *   ↻  Ctx 23%  ⎇ <branch>  <session id>  Claude 5h 83% (3h12m) · 1w 79% (5d18h) · <account>  Codex …
 *
 * Six items, each its own chip. Their order is the user's: drag a chip along the bar, or use the
 * list in the settings (drag a row, or its ↑↓). Default: as above.
 *
 * Settings → Plugins → AI Statusline (saved with ctx.storage):
 * - The order of the six items.
 * - Colors, one per item, from the theme palette or a custom color. Defaults: Claude orange, Codex
 *   blue, context green, branch purple, session id dim. A whole provider chip takes its color
 *   (labels, resets and account fainter); a plan percentage turns bold amber at 30% left and bold
 *   red at 10% left, the context bold amber from 70% and bold red from 90% — the warning colors
 *   are fixed.
 * - How the session id shows: all of it, the middle elided, the head only, or not at all, and how
 *   many characters the elided forms keep. Default: the first 14 characters.
 *
 * Claude and Codex percentages are what is LEFT (ccstatusline's invert), Ctx is the context
 * used; the tooltips spell out used %, reset clock,
 * full account and plan, and the whole session id. The Claude and Codex tooltips stay open while
 * the pointer is on them, so their text can be selected and copied with ⌘C. Click a provider chip to pick another account
 * from Orca's list (the switch goes through Orca's own switcher, so Orca, its terminals and
 * Hermes' next Claude turn all move to it); the one ↻ refreshes everything now. Click the session id to copy
 * it. Ctx, branch and session id follow the focused chat (primary or tile), like the bar's own
 * context meter. Model, effort and cwd are not repeated here: the
 * composer's model pill and the bar's workspace item already show them.
 *
 * It used to be a strip in composer.underside, which is chrome-free (no background), so the
 * transcript showed through it. The status bar has its own surface and room to spare.
 *
 * Source: this file is desktop/plugin.js of the ai-statusline package (a git checkout linked as
 * ~/.hermes/plugins/ai-statusline). Hermes copies it to ~/.hermes/desktop-plugins/ai-statusline/
 * and re-copies on every save (hot reload), so edit it here, never the copy.
 *
 * Plan windows, logins and the git branch come from the package's backend
 * (dashboard/statusline_core.py, served at /api/plugins/ai-statusline);
 * per-session figures come from the gateway's own session.info / session.usage /
 * message.complete events and the session.context_breakdown RPC.
 */

import {
  atom,
  Button,
  Codicon,
  compactNumber,
  host,
  ListRow,
  Popover,
  PopoverContent,
  PopoverTrigger,
  queryClient,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  STATUSBAR_AREAS,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useQuery,
  useValue,
  writeClipboardText
} from '@hermes/plugin-sdk'
import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'ai-statusline'
const USAGE_KEY = [ID, 'usage']
const ACCOUNTS_KEY = [ID, 'accounts']
const MAX_SESSIONS = 64

// Bound in register(): ctx.rest is scoped to /api/plugins/ai-statusline; ctx.storage is this
// plugin's own persisted store.
let rest = null
let storage = null

// runtime session id -> the fields this plugin uses, from the gateway's events.
const $infos = atom({})

const INFO_FIELDS = ['cwd', 'branch', 'stored_session_id']

function mergeInfo(sid, patch) {
  if (!sid || !patch) {
    return
  }

  const all = { ...$infos.get() }
  const next = { ...(all[sid] || {}), ...patch }

  delete all[sid]
  all[sid] = next

  const keys = Object.keys(all)

  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_SESSIONS))) {
    delete all[key]
  }

  $infos.set(all)
}

function pickInfo(payload) {
  if (!payload || typeof payload !== 'object') {
    return null
  }

  const out = {}

  for (const key of INFO_FIELDS) {
    if (typeof payload[key] === 'string') {
      out[key] = payload[key]
    }
  }

  if (payload.usage && typeof payload.usage === 'object') {
    out.usage = payload.usage
  }

  return out
}

function mergeUsage(sid, usage) {
  if (!sid || !usage || typeof usage !== 'object') {
    return
  }

  const old = $infos.get()[sid] || {}

  mergeInfo(sid, { usage: { ...(old.usage || {}), ...usage } })
}

// ── preferences (Settings → Plugins → AI Statusline) ──────────────────

// Theme palette entries, so light/dark stay readable. Blue uses the app's own classes: --ui-blue
// (#0053fd) has no dark-mode override and is too dark on a dark bar.
const PALETTE = [
  { id: 'orange', label: 'オレンジ', tone: { style: { color: 'var(--ui-orange)' } } },
  { id: 'yellow', label: '黄', tone: { style: { color: 'var(--ui-yellow)' } } },
  { id: 'green', label: '緑', tone: { style: { color: 'var(--ui-green)' } } },
  { id: 'cyan', label: '水色', tone: { style: { color: 'var(--ui-cyan)' } } },
  { id: 'blue', label: '青', tone: { className: 'text-blue-600 dark:text-blue-400' } },
  { id: 'purple', label: '紫', tone: { style: { color: 'var(--ui-purple)' } } },
  { id: 'red', label: '赤', tone: { style: { color: 'var(--ui-red)' } } },
  { id: 'accent', label: 'テーマのアクセント色', tone: { style: { color: 'var(--ui-accent)' } } },
  { id: 'gray', label: '灰色', tone: { style: { color: 'var(--ui-text-secondary)' } } },
  { id: 'dim', label: '薄い灰色', tone: { style: { color: 'var(--ui-text-quaternary)' } } },
  { id: 'custom', label: '自分で指定', tone: null }
]

const ITEMS = [
  { key: 'claude', title: 'Claude', sample: 'Claude 5h 70% (1h58m) · 1w 77% (5d15h) · Fable 100%' },
  { key: 'codex', title: 'Codex', sample: 'Codex 5h 71% (2h13m) · 1w 16% (4d22h)' },
  { key: 'ctx', title: 'コンテキスト（Ctx）', sample: 'Ctx 25%' },
  { key: 'branch', title: 'ブランチ', sample: '⎇ main' },
  { key: 'session', title: 'セッションID', sample: 'local-ffcaea7c…' }
]

const DEFAULT_COLORS = { claude: 'orange', codex: 'blue', ctx: 'green', branch: 'purple', session: 'dim' }

// Starting points for "自分で指定" (Claude's is Claude Code's own orange).
const DEFAULT_CUSTOM = { claude: '#d97757', codex: '#3b82f6', ctx: '#55a583', branch: '#9e94d5', session: '#8a8a8a' }

const HEX = /^#[0-9a-f]{6}$/i

const SESSION_ID_MODES = [
  { id: 'full', label: '全部' },
  { id: 'middle', label: '途中を…にする' },
  { id: 'head', label: '先頭だけ' },
  { id: 'hidden', label: '出さない' }
]

const SESSION_ID_LENGTHS = [10, 14, 20, 30]

const DEFAULT_SESSION_ID = { mode: 'head', length: 14 }

// What the session id preview shows when no chat is focused.
const SAMPLE_SESSION_ID = 'local-ffcaea7cdfe066da45e8c5edd570f576d9e53b55064339575b3d915325a07dea'

// The bar's items, in the order they start in. Each is drawn in one of the slots registered in
// register(), so a new order shows at once, without registering anything again.
const BAR_PARTS = [
  { key: 'refresh', title: '↻（まとめて取り直す）' },
  { key: 'ctx', title: 'コンテキスト（Ctx）' },
  { key: 'branch', title: 'ブランチ' },
  { key: 'session', title: 'セッションID' },
  { key: 'claude', title: 'Claude' },
  { key: 'codex', title: 'Codex' }
]

const DEFAULT_ORDER = BAR_PARTS.map(part => part.key)

const $prefs = atom({
  colors: { ...DEFAULT_COLORS },
  custom: { ...DEFAULT_CUSTOM },
  sessionId: { ...DEFAULT_SESSION_ID },
  order: [...DEFAULT_ORDER]
})

// A saved order, cleaned: unknown or repeated keys dropped, missing ones added at the end. An
// order saved when Ctx, branch and session id were one chip ('session') gets them in its place.
function cleanOrder(saved) {
  const list = Array.isArray(saved)
    ? saved.flatMap(key => (key === 'session' && !saved.includes('ctx') && !saved.includes('branch') ? ['ctx', 'branch', 'session'] : [key]))
    : []
  const kept = list.filter((key, index) => DEFAULT_ORDER.includes(key) && list.indexOf(key) === index)

  return [...kept, ...DEFAULT_ORDER.filter(key => !kept.includes(key))]
}

function loadPrefs() {
  const colors = { ...DEFAULT_COLORS }
  const custom = { ...DEFAULT_CUSTOM }
  const sessionId = { ...DEFAULT_SESSION_ID }
  const savedColors = storage?.get('colors', {}) || {}
  const savedCustom = storage?.get('customColors', {}) || {}
  const savedSessionId = storage?.get('sessionId', {}) || {}

  for (const { key } of ITEMS) {
    if (PALETTE.some(option => option.id === savedColors[key])) {
      colors[key] = savedColors[key]
    }

    if (typeof savedCustom[key] === 'string' && HEX.test(savedCustom[key])) {
      custom[key] = savedCustom[key]
    }
  }

  if (SESSION_ID_MODES.some(option => option.id === savedSessionId.mode)) {
    sessionId.mode = savedSessionId.mode
  }

  if (SESSION_ID_LENGTHS.includes(savedSessionId.length)) {
    sessionId.length = savedSessionId.length
  }

  $prefs.set({ colors, custom, sessionId, order: cleanOrder(storage?.get('order', null)) })
}

function savePrefs(next) {
  $prefs.set(next)
  storage?.set('colors', next.colors)
  storage?.set('customColors', next.custom)
  storage?.set('sessionId', next.sessionId)
  storage?.set('order', next.order)
}

function setColor(key, id) {
  const prefs = $prefs.get()

  savePrefs({ ...prefs, colors: { ...prefs.colors, [key]: id } })
}

function setCustom(key, hex) {
  if (!HEX.test(hex)) {
    return
  }

  const prefs = $prefs.get()

  savePrefs({ ...prefs, colors: { ...prefs.colors, [key]: 'custom' }, custom: { ...prefs.custom, [key]: hex } })
}

function setSessionId(patch) {
  const prefs = $prefs.get()

  savePrefs({ ...prefs, sessionId: { ...prefs.sessionId, ...patch } })
}

// Swap the item at `index` with its neighbour `step` (-1 left, +1 right) away.
function moveBarPart(index, step) {
  const prefs = $prefs.get()
  const order = [...prefs.order]
  const other = index + step

  if (other < 0 || other >= order.length) {
    return
  }

  ;[order[index], order[other]] = [order[other], order[index]]
  savePrefs({ ...prefs, order })
}

function resetOrder() {
  savePrefs({ ...$prefs.get(), order: [...DEFAULT_ORDER] })
}

// Put `key` just before or after `target`.
function placeBarPart(key, target, side) {
  const prefs = $prefs.get()

  if (key === target) {
    return
  }

  const order = prefs.order.filter(entry => entry !== key)
  const at = order.indexOf(target)

  if (at < 0) {
    return
  }

  order.splice(side === 'after' ? at + 1 : at, 0, key)
  savePrefs({ ...prefs, order })
}

// Dragging one of these items, in the bar (axis 'x') or the settings list (axis 'y'). Pointer
// events, like the app's own session and pane drags (src/app/chat/session-drag.ts,
// src/components/pane-shell/tree/renderer/drag-session.ts): in this app a native HTML drag starts
// but the page then gets no dragover, drop or dragend, so nothing lands. A press that moves less
// than DRAG_THRESHOLD px stays a click. Past it the source captures the pointer (other chips'
// tooltips stay shut) and the click the browser sends on release is swallowed, so a drag never
// opens an account list or copies the id. Esc drops the mark but keeps the press until release,
// so that release is swallowed too. Losing the pointer or the window ends the drag unplaced.
const DRAG_THRESHOLD = 4
const $drag = atom(null)
let cancelItemDrag = null

function itemAt(x, y, axis) {
  const el = document.elementFromPoint(x, y)?.closest?.('[data-ai-statusline-drag]')

  return el && el.getAttribute('data-ai-statusline-axis') === axis ? el : null
}

// Where a pointer at `event` would put `key`: { key, axis, over, side }, or null off the items.
function dropAt(event, key, axis) {
  const target = itemAt(event.clientX, event.clientY, axis)
  const over = target?.getAttribute('data-ai-statusline-drag')

  if (!over || over === key) {
    return null
  }

  const rect = target.getBoundingClientRect()
  const before = axis === 'x' ? event.clientX < rect.left + rect.width / 2 : event.clientY < rect.top + rect.height / 2

  return { axis, key, over, side: before ? 'before' : 'after' }
}

function startItemDrag(event, key, axis) {
  if (event.button !== 0 || event.isPrimary === false || cancelItemDrag) {
    return
  }

  const source = event.currentTarget
  const { clientX: x, clientY: y, pointerId } = event
  const listeners = new AbortController()
  const capture = { capture: true, signal: listeners.signal }
  const style = document.body.style
  let restoreStyle = null
  let started = false
  let cancelled = false

  const clearMark = () => {
    restoreStyle?.()
    restoreStyle = null
    $drag.set(null)
  }

  const close = () => {
    listeners.abort()
    clearMark()
    cancelItemDrag = null

    if (source.hasPointerCapture?.(pointerId)) {
      source.releasePointerCapture(pointerId)
    }
  }

  cancelItemDrag = close

  window.addEventListener(
    'pointermove',
    move => {
      if (move.pointerId !== pointerId || cancelled) {
        return
      }

      if (!source.isConnected || move.buttons === 0) {
        close()

        return
      }

      if (!started) {
        if (Math.hypot(move.clientX - x, move.clientY - y) < DRAG_THRESHOLD) {
          return
        }

        started = true

        const { cursor, userSelect } = style

        restoreStyle = () => Object.assign(style, { cursor, userSelect })
        style.cursor = 'grabbing'
        style.userSelect = 'none'
        source.setPointerCapture?.(pointerId)
      }

      const next = dropAt(move, key, axis) || { axis, key, over: null, side: null }
      const prev = $drag.get()

      if (prev?.over !== next.over || prev?.side !== next.side) {
        $drag.set(next)
      }
    },
    capture
  )

  window.addEventListener(
    'pointerup',
    up => {
      if (up.pointerId !== pointerId) {
        return
      }

      const drop = started && !cancelled && source.isConnected ? dropAt(up, key, axis) : null

      if (started) {
        // The click the browser sends on this release belongs to the drag (keyboard clicks,
        // detail 0, pass).
        const swallow = click => {
          if (click.detail === 0) {
            return
          }

          click.preventDefault()
          click.stopPropagation()
        }

        window.addEventListener('click', swallow, { capture: true })
        setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0)
      }

      close()

      if (drop) {
        placeBarPart(key, drop.over, drop.side)
      }
    },
    capture
  )

  const onLost = lost => {
    if (lost.pointerId === pointerId) {
      close()
    }
  }

  window.addEventListener('pointercancel', onLost, capture)
  window.addEventListener('lostpointercapture', onLost, capture)
  window.addEventListener('blur', close, { signal: listeners.signal })
  window.addEventListener(
    'keydown',
    key => {
      if (!started || key.key !== 'Escape') {
        return
      }

      key.preventDefault()
      key.stopPropagation()
      cancelled = true
      clearMark()
    },
    capture
  )
}

function dragHandlers(key, axis) {
  return {
    'data-ai-statusline-axis': axis,
    'data-ai-statusline-drag': key,
    onPointerDown: event => startItemDrag(event, key, axis)
  }
}

// A 2px accent line on the side the dragged item would land.
function dropMark(drag, key, axis) {
  if (!drag || drag.axis !== axis || drag.over !== key || drag.key === key) {
    return undefined
  }

  const width = drag.side === 'before' ? '2px' : '-2px'

  return { boxShadow: axis === 'x' ? `inset ${width} 0 0 var(--ui-accent)` : `inset 0 ${width} 0 0 var(--ui-accent)` }
}

// Drag props for a chip in the bar.
function useBarDrag(key) {
  const drag = useValue($drag)

  return { ...dragHandlers(key, 'x'), style: dropMark(drag, key, 'x') }
}

function resetColors() {
  savePrefs({ ...$prefs.get(), colors: { ...DEFAULT_COLORS }, custom: { ...DEFAULT_CUSTOM } })
}

function optionTone(id, hex) {
  if (id === 'custom') {
    return { style: { color: hex } }
  }

  return PALETTE.find(option => option.id === id)?.tone || { style: { color: 'var(--ui-text-secondary)' } }
}

function toneOf(prefs, key) {
  return optionTone(prefs.colors[key], prefs.custom[key])
}

// {className, style} for an element that wears `tone`, with `style` layered on top.
function paint(tone, style) {
  const merged = tone.style || style ? { ...(tone.style || {}), ...(style || {}) } : undefined

  return { className: tone.className, style: merged }
}

// The session id as the bar shows it; null when it is turned off. `length` counts the characters
// kept, the "…" aside.
function formatSessionId(id, { mode, length }) {
  if (mode === 'hidden') {
    return null
  }

  if (mode === 'full' || id.length <= length + 1) {
    return id
  }

  if (mode === 'middle') {
    const head = Math.ceil(length / 2)

    return `${id.slice(0, head)}…${id.slice(id.length - (length - head))}`
  }

  return `${id.slice(0, length)}…`
}

// ── formatting ────────────────────────────────────────────────────────

// The bar's own chip classes (statusbar-controls.tsx STATUSBAR_ACTION_CLASS), plus min-w-0 so a
// chip ellipsizes instead of pushing the rest of the bar out when the window is narrow.
const CHIP =
  'inline-flex h-full min-w-0 items-center gap-1 rounded-none px-1.5 text-[0.6875rem] tabular-nums text-(--ui-text-tertiary) transition-colors hover:bg-(--chrome-action-hover) hover:text-foreground'

// The same warning colors the bar's own plan-usage item uses.
const WARN = 'text-amber-600 dark:text-amber-400'
const DANGER = 'text-red-600 dark:text-red-400'
const MONO = { fontFamily: 'var(--font-mono, ui-monospace, monospace)' }

// Inside a colored segment the secondary parts are only fainter, and a warning value is bold so
// amber/red still stands out on an orange or yellow chip.
const SOFT = { opacity: 0.7 }
const FAINT = { opacity: 0.45 }
const STRONG = { fontWeight: 600 }
const PROVIDER_DOT = jsx('span', { style: FAINT, children: ' · ' })

function untilLabel(iso, now) {
  const ms = Date.parse(iso) - now

  if (!Number.isFinite(ms)) {
    return ''
  }

  if (ms <= 0) {
    return 'now'
  }

  const minutes = Math.floor(ms / 60_000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60

  if (days > 0) {
    return `${days}d${hours}h`
  }

  return hours > 0 ? `${hours}h${String(mins).padStart(2, '0')}m` : `${mins}m`
}

function clockLabel(iso) {
  const date = new Date(iso)

  return Number.isNaN(date.getTime())
    ? '?'
    : date.toLocaleString('ja-JP', {
        month: 'numeric',
        day: 'numeric',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit'
      })
}

function homeRelative(path) {
  return path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~')
}

function windowOrder(key) {
  return key === '5h' ? 0 : key === '1w' ? 1 : 2
}

// '1w Fable' -> 'Fable': the bar is short on width and every per-model window is weekly.
function shortKey(key) {
  return key.startsWith('1w ') ? key.slice(3) : key
}

function accountShort(email) {
  return email ? email.split('@')[0] : ''
}

function leftPercent(win) {
  return Math.round(100 - Math.min(100, Math.max(0, Number(win.used_percent) || 0)))
}

function useNow(ms) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms)

    return () => clearInterval(timer)
  }, [ms])

  return now
}

// Tooltip body: one row per entry. TIP_STYLE lets the bubble grow to its longest row, so every row
// stays on one line; only a row wider than the window wraps instead of running past its edge.
function lines(rows) {
  return jsx('div', {
    style: { display: 'flex', flexDirection: 'column', gap: '2px', whiteSpace: 'normal', overflowWrap: 'anywhere' },
    children: rows.filter(Boolean).map((row, index) => jsx('div', { children: row }, index))
  })
}

// The plan windows as a table, so the percentages, reset clocks and remaining times line up in
// columns (tabular digits; numbers right-aligned). A <table>, not a CSS grid: copied, a grid gives
// every cell its own line, a table one line per window (cells tab-separated; see copyAsLines).
function windowTable(windows, now) {
  const cell = (row, col, text, right) =>
    jsx(
      'td',
      { style: { padding: `${row ? 2 : 0}px 0 0 ${col ? 0.4 : 0}em`, textAlign: right ? 'right' : 'left' }, children: text },
      col
    )

  return jsx('table', {
    style: { borderCollapse: 'collapse', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
    children: jsx('tbody', {
      children: windows.map((win, row) => {
        const left = leftPercent(win)
        const reset = Boolean(win.resets_at)

        return jsxs(
          'tr',
          {
            children: [
              cell(row, 0, `${win.label}:`),
              cell(row, 1, `残り${left}%`, true),
              cell(row, 2, `（使用${100 - left}%）`, true),
              cell(row, 3, reset ? 'リセット' : ''),
              cell(row, 4, reset ? clockLabel(win.resets_at) : '', true),
              cell(row, 5, reset ? `（${untilLabel(win.resets_at, now)}）` : '', true)
            ]
          },
          win.key
        )
      })
    })
  })
}

// The app caps a bubble at 24rem; these tips take the width of their longest row, up to the window.
const TIP_STYLE = { maxWidth: 'calc(100vw - 1.5rem)', width: 'max-content' }

// A Tip whose bubble stays open while the pointer is on it, so its text (reset clocks, errors,
// branch, folder, session id) can be selected and copied with ⌘C. Every bar item uses it, so all
// the bar's bubbles behave alike. The app's Tip turns that off for every tip (tooltip.tsx: tips are
// labels, and a hoverable one can stay open over -webkit-app-region: drag chrome; the status bar is
// no-drag). The bubble's class and its positioning wrapper set pointer-events: none and the class
// user-select: none; the inline style turns both back on for this bubble only. Same 200 ms open
// delay as Tip. Escape, a click elsewhere or leaving the bubble closes it. ⌘A selects the bubble's
// text only (selectAllInTip).
const TIP_DELAY_MS = 200
const SELECTABLE = { pointerEvents: 'auto', userSelect: 'text', WebkitUserSelect: 'text' }

// Copied text from a bubble: Chromium separates a table's cells with tabs; each becomes one space,
// so a window reads 'Current session: 残り95% （使用5%） リセット 12/4(金) 04:30 （4h46m）'. Runs
// after the app's capture-phase copy guard (selection-copy-colors.ts), which owns the payload for
// this light-on-dark bubble, and replaces only its plain text.
function copyAsLines(event) {
  const text = window.getSelection()?.toString() || ''

  if (!text.includes('\t') || !event.clipboardData) {
    return
  }

  event.preventDefault()
  event.clipboardData.setData('text/plain', text.replace(/\t+/g, ' ').replace(/ +$/gm, ''))
}

// ⌘A with the selection in a copyable bubble, or the pointer on one, selects that bubble's text
// instead of the whole window. The Edit menu's Select All runs Blink's SelectAll, which first
// fires a cancelable selectstart at <body>; that is turned into selecting the bubble's label.
function selectAllInTip(event) {
  if (event.target !== document.body) {
    return
  }

  const anchor = window.getSelection()?.anchorNode
  const element = anchor?.nodeType === Node.ELEMENT_NODE ? anchor : anchor?.parentElement
  const tip = element?.closest?.('[data-ai-statusline-tip]') || document.querySelector('[data-ai-statusline-tip]:hover')

  if (!tip) {
    return
  }

  event.preventDefault()

  const range = document.createRange()
  const selection = window.getSelection()

  range.selectNodeContents(tip.querySelector('[data-slot="tooltip-label"]') || tip)
  selection.removeAllRanges()
  selection.addRange(range)
}

function CopyableTip({ children, label, style, ...props }) {
  if (!label) {
    return children
  }

  return jsxs(Tooltip, {
    delayDuration: TIP_DELAY_MS,
    disableHoverableContent: false,
    children: [
      jsx(TooltipTrigger, { asChild: true, children }),
      jsx(TooltipContent, {
        ...props,
        'data-ai-statusline-tip': '',
        onCopy: copyAsLines,
        style: { ...style, ...SELECTABLE },
        children: label
      })
    ]
  })
}

function wrapping(text) {
  return jsx('div', { style: { ...MONO, overflowWrap: 'anywhere', whiteSpace: 'normal' }, children: text })
}

// ── usage ─────────────────────────────────────────────────────────────

function refreshUsage() {
  if (!rest) {
    return
  }

  void rest('/usage?refresh=1')
    .then(data => queryClient.setQueryData(USAGE_KEY, data))
    .catch(error => host.notifyError(error, '使用量を更新できませんでした'))
}

// ── accounts (Orca's list; the switch goes through Orca) ───────────────

function useAccounts() {
  return useQuery({
    enabled: Boolean(rest),
    queryFn: () => rest('/accounts'),
    queryKey: ACCOUNTS_KEY,
    retry: false,
    staleTime: 5_000
  })
}

async function selectAccount(provider, row) {
  const data = await rest(`/select?provider=${provider}&id=${encodeURIComponent(row.id || 'system')}`)

  if (data?.error) {
    throw new Error(data.error)
  }

  queryClient.setQueryData(ACCOUNTS_KEY, data.accounts)
  host.notify({ kind: 'success', message: `切り替えました: ${row.email || row.label}` })
  refreshUsage()
}

const PRODUCT = { claude: 'Claude Code', codex: 'Codex' }

const MENU_ROW =
  'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-(--chrome-action-hover) disabled:opacity-50'

function AccountList({ provider, onDone }) {
  const accounts = useAccounts()
  const [busy, setBusy] = useState(null)
  const note = text => jsx('div', { className: 'px-2 py-1.5 text-xs', style: { color: 'var(--ui-text-secondary)' }, children: text })

  if (accounts.isLoading) {
    return note('読み込み中…')
  }

  const data = accounts.data

  if (!data || data.error || accounts.isError) {
    return note(`Orcaから一覧を取れません: ${data?.error || accounts.error?.message || ''}`)
  }

  const part = data[provider] || { accounts: [] }
  const rows = [
    ...(part.system ? [{ id: null, email: part.system.email, label: 'システムの既定（~/.codex）', active: part.system.active }] : []),
    ...part.accounts
  ]

  if (!rows.length) {
    return note('Orcaに登録されたアカウントがありません')
  }

  const choose = row => {
    if (row.active) {
      onDone()

      return
    }

    setBusy(row.id || 'system')
    selectAccount(provider, row)
      .then(onDone)
      .catch(error => host.notifyError(error, 'アカウントを切り替えられませんでした'))
      .finally(() => setBusy(null))
  }

  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '16rem' },
    children: [
      jsx('div', { className: 'px-2 pb-1 text-[0.6875rem]', style: { color: 'var(--ui-text-tertiary)' }, children: `${PRODUCT[provider]}のアカウント` }),
      ...rows.map(row =>
        jsxs(
          'button',
          {
            className: MENU_ROW,
            disabled: busy !== null,
            onClick: () => choose(row),
            type: 'button',
            children: [
              jsx('span', { style: { width: '1em', textAlign: 'center' }, children: row.active ? '✓' : '' }),
              jsxs('span', {
                style: { display: 'flex', flexDirection: 'column', minWidth: 0 },
                children: [
                  jsx('span', { style: { overflowWrap: 'anywhere' }, children: row.email || row.label }),
                  row.label ? jsx('span', { style: { color: 'var(--ui-text-tertiary)' }, children: row.label }) : null
                ]
              }),
              busy === (row.id || 'system') ? jsx('span', { style: { marginLeft: 'auto' }, children: '…' }) : null
            ]
          },
          row.id || 'system'
        )
      )
    ]
  })
}

function useUsage() {
  return useQuery({
    enabled: Boolean(rest),
    queryFn: () => rest('/usage'),
    queryKey: USAGE_KEY,
    // The backend answers from its cache between fetches, so a short poll costs little and an
    // account switch in Orca (which rewrites the Claude login) reaches the bar within 15 s.
    refetchInterval: 15_000,
    retry: 1,
    staleTime: 10_000
  })
}

function ProviderChip({ provider, name }) {
  const bar = useBarDrag(provider)
  const [open, setOpen] = useState(false)
  const now = useNow(30_000)
  const usage = useUsage()
  const prefs = useValue($prefs)

  if (usage.isError && !usage.data) {
    // One chip says the backend is unreachable; the other provider's chip stays out of the way.
    return provider === 'claude'
      ? jsx(CopyableTip, {
          label: lines([
            'ai-statusline: バックエンドに届きません',
            'config.yaml の plugins.enabled と Gateway を確認',
            String(usage.error?.message || usage.error || '')
          ]),
          children: jsx('button', { ...bar, className: CHIP, onClick: refreshUsage, type: 'button', children: 'ai-statusline ?' })
        })
      : null
  }

  const data = usage.data?.[provider]
  const windows = [...(data?.windows || [])].sort((a, b) => windowOrder(a.key) - windowOrder(b.key))
  const tone = paint(toneOf(prefs, provider))
  const parts = [jsx('span', { children: `${name} ` }, 'name')]

  if (!windows.length) {
    parts.push(jsx('span', { style: SOFT, children: usage.isLoading ? '…' : '—' }, 'none'))
  }

  windows.forEach((win, index) => {
    const left = leftPercent(win)
    const reset = win.resets_at ? untilLabel(win.resets_at, now) : ''
    const alert = left <= 10 ? DANGER : left <= 30 ? WARN : undefined

    if (index) {
      parts.push(jsx('span', { children: PROVIDER_DOT }, `dot-${index}`))
    }

    parts.push(
      jsxs(
        'span',
        {
          children: [
            jsx('span', { style: SOFT, children: `${shortKey(win.key)} ` }),
            jsx('span', { className: alert, style: alert ? STRONG : undefined, children: `${left}%` }),
            reset ? jsx('span', { style: SOFT, children: ` (${reset})` }) : null
          ]
        },
        win.key
      )
    )
  })

  if (data?.email) {
    parts.push(jsx('span', { children: PROVIDER_DOT }, 'dot-account'))
    parts.push(jsx('span', { style: SOFT, children: accountShort(data.email) }, 'account'))
  }

  const tip = lines([
    windows.length ? windowTable(windows, now) : null,
    data?.email ? `アカウント: ${data.email}${data.plan ? `（${data.plan}）` : ''}` : null,
    data?.account_error ? `アカウント: ${data.account_error}` : null,
    data?.error ? `取得できない理由: ${data.error}` : null,
    data?.fetched_at ? `取得: ${clockLabel(data.fetched_at)}` : null,
    'クリックでアカウントを切り替え・ドラッグで並べ替え'
  ])

  const chip = jsx(CopyableTip, {
    label: open ? null : tip,
    style: TIP_STYLE,
    children: jsx(PopoverTrigger, {
      asChild: true,
      children: jsx('button', {
        ...bar,
        className: CHIP,
        type: 'button',
        // The color sits on this inner span: the chip's own class sets the bar's gray, and two
        // Tailwind text colors on one element would race on stylesheet order.
        children: jsx('span', {
          className: ['truncate', tone.className].filter(Boolean).join(' '),
          style: tone.style,
          children: parts
        })
      })
    })
  })

  return jsxs(Popover, {
    onOpenChange: setOpen,
    open,
    children: [
      chip,
      jsx(PopoverContent, {
        align: 'start',
        side: 'top',
        style: { padding: '6px', width: 'auto' },
        children: open ? jsx(AccountList, { onDone: () => setOpen(false), provider }) : null
      })
    ]
  })
}

// One ↻ for the whole strip: Claude and Codex usage and logins (forced past the backend's
// cache), the account lists, and the branch and context chips, all at once.
function refreshAll() {
  refreshUsage()
  void queryClient.invalidateQueries({
    predicate: query => query.queryKey[0] === ID && query.queryKey[1] !== USAGE_KEY[1]
  })
}

const REFRESH_LABEL = 'Claude・Codex・コンテキスト・ブランチを今すぐ取り直す'

function RefreshButton() {
  const bar = useBarDrag('refresh')

  return jsx(CopyableTip, {
    label: lines([REFRESH_LABEL, 'ドラッグで並べ替え']),
    children: jsx('button', {
      ...bar,
      'aria-label': REFRESH_LABEL,
      className: CHIP,
      onClick: refreshAll,
      type: 'button',
      children: jsx('span', { style: SOFT, children: '↻' })
    })
  })
}

// One position in the bar: draws whichever item the saved order puts there.
function BarSlot({ index }) {
  const prefs = useValue($prefs)
  const key = prefs.order[index]

  if (key === 'refresh') {
    return jsx(RefreshButton, {})
  }

  if (key === 'ctx') {
    return jsx(CtxChip, {})
  }

  if (key === 'branch') {
    return jsx(BranchChip, {})
  }

  if (key === 'session') {
    return jsx(SessionIdChip, {})
  }

  if (key === 'claude') {
    // Keyed: when a drag swaps Claude and Codex in this slot, an open account list closes
    // instead of moving to the other provider.
    return jsx(ProviderChip, { name: 'Claude', provider: 'claude' }, 'claude')
  }

  if (key === 'codex') {
    // Keyed: when a drag swaps Claude and Codex in this slot, an open account list closes
    // instead of moving to the other provider.
    return jsx(ProviderChip, { name: 'Codex', provider: 'codex' }, 'codex')
  }

  return null
}

// ── focused session ───────────────────────────────────────────────────

function contextReading(usage) {
  const max = Number(usage?.context_max) || 0
  const used = Number(usage?.context_used) || 0

  if (!max) {
    // Only the stored row's last prompt size is known: tokens, no percentage.
    return used > 0 ? { percent: null, used, max: 0 } : null
  }

  const percent =
    usage?.context_percent !== undefined && Number.isFinite(Number(usage.context_percent))
      ? Number(usage.context_percent)
      : (used / max) * 100

  return { percent: Math.round(percent), used, max }
}

// The focused chat's context, place, branch and id. The three chips below each call this; their
// queries share keys, so they are fetched once.
// `context` and `branch` turn on the two lookups only the chip that shows them needs (the git one
// polls), so the Ctx, branch and id chips do not each run them.
function useFocusedSession({ branch: wantBranch = false, context: wantContext = false } = {}) {
  const infos = useValue($infos)
  const primaryRuntimeId = useValue(host.state.activeSessionId)
  const focusedRuntimeId = useValue(host.state.focusedSessionId)
  const focusedStoredId = useValue(host.state.focusedStoredSessionId)
  const focusedUsage = useValue(host.state.focusedUsage)
  const primaryCwd = useValue(host.state.cwd)

  // The chat the user is in (a tile when one has focus, else the primary chat). On the desktop
  // Gateway the runtime id is the same string as the stored id.
  const sessionKey = focusedRuntimeId || focusedStoredId || primaryRuntimeId || null
  const isPrimary = !focusedRuntimeId || focusedRuntimeId === primaryRuntimeId

  const eventInfo = sessionKey
    ? infos[sessionKey] ||
      (focusedStoredId && infos[focusedStoredId]) ||
      Object.values(infos).find(entry => entry?.stored_session_id === (focusedStoredId || sessionKey)) ||
      null
    : null

  // Until the Gateway's next session.info event for this session (the plugin loaded mid-session,
  // or the session has not run a turn since): its stored row.
  const lookupId = focusedStoredId || sessionKey

  const stored = useQuery({
    enabled: Boolean(rest) && Boolean(lookupId) && !eventInfo?.cwd,
    queryFn: () => rest(`/session?id=${encodeURIComponent(lookupId)}`),
    queryKey: [ID, 'session', lookupId],
    retry: false,
    staleTime: 30_000
  })

  const row = stored.data?.found ? stored.data : {}
  const liveUsage = Number(focusedUsage?.context_max) > 0 ? focusedUsage : null
  const eventUsage = Number(eventInfo?.usage?.context_max) > 0 ? eventInfo.usage : null

  // The source Hermes's own context meter reads for a session that has not reported usage yet
  // (read-only estimate: no provider call).
  const breakdown = useQuery({
    enabled: wantContext && Boolean(sessionKey) && !liveUsage && !eventUsage,
    queryFn: () => host.request('session.context_breakdown', { session_id: sessionKey }),
    queryKey: [ID, 'context', sessionKey],
    retry: false,
    staleTime: 60_000
  })

  const breakdownUsage = Number(breakdown.data?.context_max) > 0 ? breakdown.data : null

  const ctx = contextReading(
    liveUsage ||
      eventUsage ||
      breakdownUsage ||
      (Number(row.last_prompt_tokens) > 0 ? { context_used: Number(row.last_prompt_tokens) } : null)
  )

  const cwd = eventInfo?.cwd || row.cwd || (isPrimary ? primaryCwd || '' : '')

  const git = useQuery({
    enabled: wantBranch && Boolean(cwd) && Boolean(rest),
    queryFn: () => rest(`/git?cwd=${encodeURIComponent(cwd)}`),
    queryKey: [ID, 'git', cwd],
    refetchInterval: 15_000,
    retry: false,
    staleTime: 5_000
  })

  const branch = git.data?.branch || eventInfo?.branch || ''
  const sessionId = eventInfo?.stored_session_id || focusedStoredId || row.stored_session_id || sessionKey || ''

  return { branch, ctx, cwd, sessionId }
}

// A truncating span in `tone` (one element: the chip's class sets the bar's gray, and two Tailwind
// text colors on one element would race on stylesheet order).
function toneSpan(tone) {
  return { className: ['truncate', tone.className].filter(Boolean).join(' '), style: tone.style }
}

function CtxChip() {
  const bar = useBarDrag('ctx')
  const prefs = useValue($prefs)
  const { ctx, sessionId } = useFocusedSession({ context: true })

  if (!sessionId) {
    return null
  }

  // The whole segment ("Ctx" and its value) takes one color: the chosen one, amber from 70%, red
  // from 90%. Like the provider chips, the label is fainter and a warning value is bold.
  const percent = ctx && ctx.percent !== null ? ctx.percent : null
  const warning = percent !== null && percent >= 90 ? DANGER : percent !== null && percent >= 70 ? WARN : null
  const ctxTone = warning ? { className: warning } : paint(toneOf(prefs, 'ctx'))
  const ctxValue = ctx ? (percent !== null ? `${percent}%` : `${compactNumber(ctx.used)} tok`) : '—'
  const idHidden = prefs.sessionId.mode === 'hidden'

  const tip = lines([
    ctx
      ? ctx.percent !== null
        ? `コンテキスト: ${ctx.percent}%（${compactNumber(ctx.used)}/${compactNumber(ctx.max)}）`
        : `コンテキスト: 直近の呼び出しのプロンプト ${compactNumber(ctx.used)} tokens（上限は次のターンで出ます）`
      : 'コンテキスト: まだ数字がありません',
    // With the id chip turned off, Ctx keeps the id's tooltip and copy (as the one combined chip did).
    ...(idHidden ? ['セッションID:', wrapping(sessionId), 'クリックでセッションIDをコピー・ドラッグで並べ替え'] : ['ドラッグで並べ替え'])
  ])

  return jsx(CopyableTip, {
    label: tip,
    style: TIP_STYLE,
    children: jsx('button', {
      ...bar,
      className: CHIP,
      onClick: idHidden ? () => copySessionId(sessionId) : undefined,
      type: 'button',
      children: jsx('span', {
        className: 'truncate',
        children: jsxs('span', {
          ...ctxTone,
          children: [
            jsx('span', { style: SOFT, children: 'Ctx ' }),
            jsx('span', { style: warning ? STRONG : undefined, children: ctxValue })
          ]
        })
      })
    })
  })
}

function BranchChip() {
  const bar = useBarDrag('branch')
  const prefs = useValue($prefs)
  const { branch, cwd, sessionId } = useFocusedSession({ branch: true })

  if (!sessionId || !branch) {
    return null
  }

  return jsx(CopyableTip, {
    label: lines([`ブランチ: ${branch}`, cwd ? `場所: ${homeRelative(cwd)}` : null, 'ドラッグで並べ替え']),
    style: TIP_STYLE,
    children: jsx('button', {
      ...bar,
      className: CHIP,
      type: 'button',
      children: jsx('span', { ...toneSpan(toneOf(prefs, 'branch')), children: `⎇ ${branch}` })
    })
  })
}

function copySessionId(sessionId) {
  void writeClipboardText(sessionId).then(() => host.notify({ kind: 'success', message: `コピーしました: ${sessionId}` }))
}

function SessionIdChip() {
  const bar = useBarDrag('session')
  const prefs = useValue($prefs)
  const { cwd, sessionId } = useFocusedSession()
  const shownId = sessionId ? formatSessionId(sessionId, prefs.sessionId) : null

  if (!shownId) {
    return null
  }

  return jsx(CopyableTip, {
    label: lines([cwd ? `場所: ${homeRelative(cwd)}` : null, 'セッションID:', wrapping(sessionId), 'クリックでセッションIDをコピー・ドラッグで並べ替え']),
    style: TIP_STYLE,
    children: jsx('button', {
      ...bar,
      className: CHIP,
      onClick: () => copySessionId(sessionId),
      type: 'button',
      children: jsx('span', { ...toneSpan(toneOf(prefs, 'session')), children: shownId })
    })
  })
}

// ── settings page ─────────────────────────────────────────────────────

function Swatch({ tone }) {
  return jsx('span', {
    ...paint(tone, { alignItems: 'center', display: 'inline-flex' }),
    children: jsx('span', {
      style: { background: 'currentColor', borderRadius: '999px', display: 'inline-block', height: '10px', width: '10px' }
    })
  })
}

function ColorRow({ item }) {
  const prefs = useValue($prefs)
  const value = prefs.colors[item.key]
  const hex = prefs.custom[item.key]

  const select = jsxs(Select, {
    onValueChange: next => setColor(item.key, next),
    value,
    children: [
      jsx(SelectTrigger, { className: 'text-xs', style: { width: '190px' }, children: jsx(SelectValue, {}) }),
      jsx(SelectContent, {
        children: PALETTE.map(option =>
          jsx(
            SelectItem,
            {
              value: option.id,
              children: jsxs('span', {
                style: { alignItems: 'center', display: 'inline-flex', gap: '8px' },
                children: [jsx(Swatch, { tone: optionTone(option.id, hex) }), option.label]
              })
            },
            option.id
          )
        )
      })
    ]
  })

  const picker =
    value === 'custom'
      ? jsx('input', {
          'aria-label': `${item.title}の色`,
          onChange: event => setCustom(item.key, event.target.value),
          style: {
            background: 'transparent',
            border: '1px solid var(--ui-stroke-secondary)',
            borderRadius: '4px',
            cursor: 'pointer',
            height: '28px',
            padding: '2px',
            width: '40px'
          },
          title: `${hex}（クリックで色を選ぶ）`,
          type: 'color',
          value: hex
        })
      : null

  return jsx(ListRow, {
    action: jsxs('div', { style: { alignItems: 'center', display: 'flex', gap: '8px' }, children: [picker, select] }),
    description: jsx('span', { ...paint(toneOf(prefs, item.key), MONO), children: item.sample }),
    title: item.title
  })
}

function SessionIdRows() {
  const prefs = useValue($prefs)
  const focusedStoredId = useValue(host.state.focusedStoredSessionId)
  const { mode, length } = prefs.sessionId
  const example = focusedStoredId || SAMPLE_SESSION_ID
  const shown = formatSessionId(example, prefs.sessionId)

  return jsxs('div', {
    children: [
      jsx(ListRow, {
        action: jsx(SegmentedControl, {
          onChange: next => setSessionId({ mode: next }),
          options: SESSION_ID_MODES,
          sizing: 'content',
          value: mode
        }),
        description: shown
          ? jsx('span', { ...paint(toneOf(prefs, 'session'), { ...MONO, overflowWrap: 'anywhere' }), children: shown })
          : '一番下のバーにセッションIDの項目を出しません。Ctxにマウスを乗せるとIDが全部出て、クリックでコピーできます。',
        title: 'セッションIDの出し方'
      }),
      mode === 'middle' || mode === 'head'
        ? jsx(ListRow, {
            action: jsx(SegmentedControl, {
              onChange: next => setSessionId({ length: Number(next) }),
              options: SESSION_ID_LENGTHS.map(count => ({ id: String(count), label: `${count}文字` })),
              sizing: 'content',
              value: String(length)
            }),
            description:
              mode === 'middle'
                ? '先頭と末尾を合わせて残す文字数です（「…」は数えません）。'
                : '先頭から残す文字数です（「…」は数えません）。',
            title: '残す文字数'
          })
        : null
    ]
  })
}

function OrderRows() {
  const prefs = useValue($prefs)
  const drag = useValue($drag)
  const last = prefs.order.length - 1

  return jsxs('div', {
    children: [
      jsx(ListRow, {
        description:
          '一番下のバーに出す順番です。上から順に、バーの左から並びます。行をドラッグするか↑↓で入れ替えます。バーの上で項目をドラッグしても入れ替えられます。すぐバーに反映され、再起動しても残ります。アプリの項目（ワークスペースなど）より前には出せません。',
        title: '並び順',
        wide: true
      }),
      ...prefs.order.map((key, index) => {
        const title = BAR_PARTS.find(part => part.key === key)?.title || key

        return jsx(
          'div',
          {
            ...dragHandlers(key, 'y'),
            // ↑↓ stay buttons: a press on them never turns into a drag.
            onPointerDown: event => {
              if (!event.target.closest?.('button')) {
                startItemDrag(event, key, 'y')
              }
            },
            className: 'cursor-grab active:cursor-grabbing',
            style: dropMark(drag, key, 'y'),
            children: jsx(ListRow, {
              action: jsxs('div', {
                style: { alignItems: 'center', display: 'flex', gap: '4px' },
                children: [
                  jsx(Button, {
                    'aria-label': `${title}を左へ`,
                    disabled: index === 0,
                    onClick: () => moveBarPart(index, -1),
                    size: 'icon-sm',
                    variant: 'outline',
                    children: '↑'
                  }),
                  jsx(Button, {
                    'aria-label': `${title}を右へ`,
                    disabled: index === last,
                    onClick: () => moveBarPart(index, 1),
                    size: 'icon-sm',
                    variant: 'outline',
                    children: '↓'
                  })
                ]
              }),
              // The app's own drag handle (gripper, as on its pane edit bar), so the row reads as draggable.
              title: jsxs('span', {
                style: { alignItems: 'center', display: 'inline-flex', gap: '6px' },
                children: [
                  jsx(Codicon, { name: 'gripper', size: '0.8125rem', style: { color: 'var(--ui-text-tertiary)' } }),
                  `${index + 1}. ${title}`
                ]
              })
            })
          },
          key
        )
      }),
      jsx(ListRow, {
        action: jsx(Button, { onClick: resetOrder, size: 'sm', variant: 'outline', children: '初期の並びに戻す' }),
        description: '左から↻・Ctx・ブランチ・セッションID・Claude・Codexに戻します。',
        title: '初期の並び'
      })
    ]
  })
}

function SettingsPage() {
  return jsxs('div', {
    children: [
      jsx(OrderRows, {}),
      jsx(ListRow, {
        description:
          '一番下のバーに出すClaude・Codex・コンテキスト・ブランチ・セッションIDの色です。選ぶとすぐバーに反映され、再起動しても残ります。警告の色（残り30%以下・Ctx 70%以上は黄、残り10%以下・Ctx 90%以上は赤）は変わりません。',
        title: '文字の色',
        wide: true
      }),
      ...ITEMS.map(item => jsx(ColorRow, { item }, item.key)),
      jsx(ListRow, {
        action: jsx(Button, { onClick: resetColors, size: 'sm', variant: 'outline', children: '初期の色に戻す' }),
        description: 'Claudeはオレンジ、Codexは青、コンテキストは緑、ブランチは紫、セッションIDは薄い灰色に戻します。',
        title: '初期の色'
      }),
      jsx(SessionIdRows, {})
    ]
  })
}

export default {
  id: ID,
  name: 'AI Statusline',
  register(ctx) {
    rest = (path, opts) => ctx.rest(path, opts)
    storage = ctx.storage
    loadPrefs()
    document.addEventListener('selectstart', selectAllInTip, true)
    ctx.onDispose(() => {
      cancelItemDrag?.()
      document.removeEventListener('selectstart', selectAllInTip, true)
      rest = null
      storage = null
    })


    ctx.onEvent('session.info', event => mergeInfo(event?.session_id, pickInfo(event?.payload)))
    ctx.onEvent('session.usage', event => mergeUsage(event?.session_id, event?.payload?.usage))
    ctx.onEvent('message.complete', event => {
      mergeUsage(event?.session_id, event?.payload?.usage)
      // A turn just spent quota: ask again (the backend still reuses an answer younger than 60 s).
      void queryClient.invalidateQueries({ queryKey: USAGE_KEY })
    })

    // Fixed slots, left to right; each draws the item the saved order puts there (BarSlot).
    BAR_PARTS.forEach((_, index) => {
      ctx.register({
        id: `slot-${index + 1}`,
        area: STATUSBAR_AREAS.left,
        order: 300 + index * 10,
        render: () => jsx(BarSlot, { index })
      })
    })

    // Settings → Plugins → AI Statusline. Feature-detected so the plugin still loads on hosts
    // that predate the helper.
    ctx.registerSettingsPage?.({
      id: 'settings',
      title: 'AI Statusline',
      icon: 'symbol-color',
      render: () => jsx(SettingsPage, {})
    })
  }
}
