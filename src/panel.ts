// Isolated `ui: "html"` single-view bot-focused panel for gchat-bot-connector.
// Zero external dependencies, no raw HTML injection, strict safe DOM rendering, native <dialog> modal.
import { PANEL_CSS } from './panel-styles'
import {
  buildBotSections,
  createUndoController,
  fallbackInitialsAvatar,
  filterBotThreads,
  formatBotCounts,
  formatCountdown,
  formatRelativeTime,
  getBotMetaStatus,
  hasConnectionAttention,
  isConsolePendingLocked,
  isHimmesListenerLocked,
  resolveFocusedBotId,
  shouldCollapseHowToAsk,
  type BotSection,
  type ScopedAllowedUser
} from './panel-view'
import type {
  AllowedUser,
  BotAvatar,
  ConnectorUiSnapshot,
  HealthCheckItem,
  ListenerStatus,
  ProvisionJobState,
  RouteRecord,
  RuntimeProbeResult
} from './protocol'

const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/
const UNDO_GRACE_MS = 4000
const COPY_FEEDBACK_MS = 1500
const SEARCH_ANNOUNCE_MS = 250
const SIGNIN_TIMEOUT_MS = 310_000
const PROJECT_PREFLIGHT_TIMEOUT_MS = 60_000
const PROVISION_START_TIMEOUT_MS = 60_000
const SESSION_EXPIRED_RE = /reauth|expired|sign in again|invalid_grant|invalid_rapt|unauthenticated/i
const WORKSPACE_FALLBACK_NOTE =
  'Google Chat apps require a Google Workspace Business or Enterprise account (consumer Gmail accounts are not eligible).'
const SAFE_DATA_URI_RE = /^data:image\/(png|svg\+xml);base64,[A-Za-z0-9+/=]+$/
const SAFE_HEX_RE = /^#[0-9a-fA-F]{6}$/
const SVG_NS = 'http://www.w3.org/2000/svg'

export type FrameDisposable = { dispose(): void }

export type OrcaFrameApiLike = {
  plugin: {
    request: <T = unknown>(
      name: string,
      input?: unknown,
      options?: { timeoutMs?: number }
    ) => Promise<T>
    on: (event: string, handler: (payload: unknown) => void) => FrameDisposable
  }
  on?: (event: string, handler: (payload: unknown) => void) => FrameDisposable
  shell?: {
    openExternal: (url: string) => Promise<{ opened: boolean; reason?: string }>
  }
  files?: {
    saveAs: (options: {
      suggestedName?: string
      mimeType?: string
      data: string
    }) => Promise<{ status: string }>
  }
}

export type MountPanelOptions = {
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  initialBotId?: string
  initialOpenDialog?: boolean
  initialDropdownOpen?: boolean
  initialSearchOpen?: boolean
  copyText?: (text: string) => Promise<boolean>
}

export type PanelHandle = {
  dispose: () => void
  getSnapshot: () => ConnectorUiSnapshot | null
  getFocusedBotId: () => string | null
  openConnectionDialog: () => void
  closeConnectionDialog: () => void
}

type ErrorSection =
  | 'chats'
  | 'people'
  | 'dialog'
  | 'host'
  | 'listener'
  | 'credential'
  | 'console'
  | 'setup'
  | 'import'
  | 'pairing'
  | 'probe'
  | 'export'
  | 'disconnect'

type HealthFixAction = NonNullable<HealthCheckItem['fixAction']>

function healthFixBusyKey(action: HealthFixAction): string {
  switch (action) {
    case 'signin':
      return 'signin'
    case 'retry-host':
      return 'retry-host'
    case 'replace-key':
      return 'replace-key'
    case 'restart-listener':
      return 'restart-listener'
    case 'switch-keyless':
      return 'switch-keyless'
    case 'check-membership':
      return 'check-membership'
    case 'run-probe':
      return 'probe'
  }
}

function healthFixBusyLabel(action: HealthFixAction): string {
  switch (action) {
    case 'signin':
      return 'Signing in…'
    case 'retry-host':
      return 'Retrying…'
    case 'replace-key':
      return 'Replacing key…'
    case 'restart-listener':
      return 'Restarting listener…'
    case 'switch-keyless':
      return 'Switching…'
    case 'check-membership':
      return 'Checking…'
    case 'run-probe':
      return 'Probing…'
  }
}

function healthFixDefaultLabel(action: HealthFixAction): string {
  switch (action) {
    case 'signin':
      return 'Sign in again'
    case 'retry-host':
      return 'Retry host'
    case 'replace-key':
      return 'Replace key'
    case 'restart-listener':
      return 'Restart listener'
    case 'switch-keyless':
      return 'Switch to keyless'
    case 'check-membership':
      return 'Check membership'
    case 'run-probe':
      return 'Run probe'
  }
}

function credentialStoreName(cur: ConnectorUiSnapshot | null): string {
  return cur?.platform === 'darwin' ? 'Keychain' : 'secure credential store'
}

function isSessionExpiredProvision(cur: ConnectorUiSnapshot, job: ProvisionJobState): boolean {
  return cur.preflight.state === 'signed-out' || (Boolean(job.error) && SESSION_EXPIRED_RE.test(job.error))
}

type PendingRouteUndo = {
  route: RouteRecord
  index: number
  botId: string
  spaceLabel: string
}

type PendingUserUndo = {
  botId: string
  user: AllowedUser
  occurrences: { routeId: string; index: number }[]
  routeLabels: string[]
}

type LastMovedBanner = {
  routeId: string
  spaceLabel: string
  fromBotId: string
  fromBotName: string
  toBotId: string
  toBotName: string
  undoError?: string
}

type IconName =
  | 'gear'
  | 'plus'
  | 'trash'
  | 'search'
  | 'chevron'
  | 'check'
  | 'close'
  | 'refresh'
  | 'alert'
  | 'copy'
  | 'external'
  | 'arrow'

type FocusSnapshot = {
  focusId: string | null
  selectionStart: number | null
  selectionEnd: number | null
  scrollTop: number
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function makeSvg(
  children: Array<{ tag: 'path' | 'circle' | 'rect'; attrs: Record<string, string> }>,
  className = 'og-ico',
  strokeWidth = '2'
): SVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', strokeWidth)
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', className)
  for (const child of children) {
    const node = document.createElementNS(SVG_NS, child.tag)
    for (const [k, v] of Object.entries(child.attrs)) node.setAttribute(k, v)
    svg.appendChild(node)
  }
  return svg
}

function icon(name: IconName, small = false): SVGElement {
  const cls = small ? 'og-ico og-ico-sm' : 'og-ico'
  switch (name) {
    case 'gear':
      return makeSvg(
        [
          { tag: 'circle', attrs: { cx: '12', cy: '12', r: '3' } },
          {
            tag: 'path',
            attrs: {
              d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z'
            }
          }
        ],
        cls
      )
    case 'plus':
      return makeSvg([{ tag: 'path', attrs: { d: 'M12 5v14M5 12h14' } }], cls)
    case 'trash':
      return makeSvg(
        [{ tag: 'path', attrs: { d: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6' } }],
        cls
      )
    case 'search':
      return makeSvg(
        [
          { tag: 'circle', attrs: { cx: '11', cy: '11', r: '8' } },
          { tag: 'path', attrs: { d: 'm21 21-4.3-4.3' } }
        ],
        cls
      )
    case 'chevron':
      return makeSvg([{ tag: 'path', attrs: { d: 'm6 9 6 6 6-6' } }], cls)
    case 'check':
      return makeSvg([{ tag: 'path', attrs: { d: 'M20 6 9 17l-5-5' } }], cls, '2.2')
    case 'close':
      return makeSvg([{ tag: 'path', attrs: { d: 'M18 6 6 18M6 6l12 12' } }], cls)
    case 'refresh':
      return makeSvg(
        [
          { tag: 'path', attrs: { d: 'M21 12a9 9 0 1 1-2.64-6.36L21 8' } },
          { tag: 'path', attrs: { d: 'M21 3v5h-5' } }
        ],
        cls
      )
    case 'alert':
      return makeSvg(
        [
          { tag: 'path', attrs: { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z' } },
          { tag: 'path', attrs: { d: 'M12 9v4M12 17h.01' } }
        ],
        cls,
        '2.2'
      )
    case 'copy':
      return makeSvg(
        [
          { tag: 'rect', attrs: { x: '9', y: '9', width: '13', height: '13', rx: '2' } },
          { tag: 'path', attrs: { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' } }
        ],
        cls
      )
    case 'external':
      return makeSvg(
        [{ tag: 'path', attrs: { d: 'M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' } }],
        cls
      )
    case 'arrow':
      return makeSvg([{ tag: 'path', attrs: { d: 'M5 12h14m-6-6 6 6-6 6' } }], cls)
  }
}

function rtlIcon(name: 'arrow' | 'external', small = false): HTMLSpanElement {
  const wrap = el('span', 'og-rtl-flip')
  wrap.setAttribute('aria-hidden', 'true')
  wrap.appendChild(icon(name, small))
  return wrap
}

function rtlArrow(): HTMLSpanElement {
  return rtlIcon('arrow', true)
}

function statusMeta(status: ListenerStatus): { label: string; cls: string } {
  switch (status) {
    case 'connected':
      return { label: 'Connected', cls: 'og-badge og-badge-ok' }
    case 'paused':
      return { label: 'Paused', cls: 'og-badge' }
    case 'pairing':
      return { label: 'Pairing', cls: 'og-badge og-badge-accent' }
    case 'reconnecting':
      return { label: 'Reconnecting', cls: 'og-badge og-badge-warn' }
    case 'error':
      return { label: 'Alert', cls: 'og-badge og-badge-err' }
    default:
      return { label: 'Not connected', cls: 'og-badge' }
  }
}

function fillInitialsTile(tile: HTMLSpanElement, botId: string, botName: string, provided?: BotAvatar): void {
  const fallback =
    provided?.kind === 'initials' ? provided : fallbackInitialsAvatar(botId, botName)
  if (fallback.kind === 'initials') {
    tile.replaceChildren(document.createTextNode(fallback.initials))
    if (SAFE_HEX_RE.test(fallback.backgroundColor)) {
      tile.style.backgroundColor = fallback.backgroundColor
    }
  }
}

function renderAvatar(
  avatar: BotAvatar | undefined,
  botId: string,
  botName: string,
  size: 'sm' | 'md' | 'lg',
  statusOnline?: boolean
): HTMLSpanElement {
  const wrap = el('span', 'og-avatar-wrap')
  const tileCls =
    size === 'lg' ? 'og-avatar og-avatar-lg' : size === 'sm' ? 'og-avatar og-avatar-sm' : 'og-avatar'
  const tile = el('span', tileCls)
  tile.setAttribute('aria-hidden', 'true')

  const resolved = avatar ?? fallbackInitialsAvatar(botId, botName)
  if (resolved.kind === 'image' && SAFE_DATA_URI_RE.test(resolved.dataUri)) {
    if (resolved.backgroundColor && SAFE_HEX_RE.test(resolved.backgroundColor)) {
      tile.style.backgroundColor = resolved.backgroundColor
    }
    const img = document.createElement('img')
    img.className = 'og-avatar-img'
    img.src = resolved.dataUri
    img.alt = ''
    img.decoding = 'async'
    let fellBack = false
    img.addEventListener('error', () => {
      if (fellBack) return
      fellBack = true
      fillInitialsTile(tile, botId, botName)
    })
    tile.appendChild(img)
  } else if (resolved.kind === 'emoji' && resolved.emoji.trim()) {
    if (resolved.backgroundColor && SAFE_HEX_RE.test(resolved.backgroundColor)) {
      tile.style.backgroundColor = resolved.backgroundColor
    }
    tile.appendChild(el('span', 'og-avatar-emoji', resolved.emoji))
  } else {
    fillInitialsTile(tile, botId, botName, resolved)
  }

  wrap.appendChild(tile)
  if (statusOnline !== undefined) {
    const dot = el('span', `og-avatar-status ${statusOnline ? 'og-dot-ok' : 'og-dot-warn'}`)
    dot.setAttribute('aria-hidden', 'true')
    wrap.appendChild(dot)
  }
  return wrap
}

function makeSelect(
  id: string,
  options: Array<{ value: string; label: string; disabled?: boolean }>,
  value: string,
  placeholder?: string
): { wrap: HTMLDivElement; select: HTMLSelectElement } {
  const wrap = el('div', 'og-select-wrap')
  const select = document.createElement('select')
  select.id = id
  select.className = 'og-select'
  select.setAttribute('data-focus-id', id)
  if (placeholder && !value) {
    const ph = document.createElement('option')
    ph.value = ''
    ph.textContent = placeholder
    ph.disabled = true
    ph.selected = true
    select.appendChild(ph)
  }
  for (const opt of options) {
    const o = document.createElement('option')
    o.value = opt.value
    o.textContent = opt.label
    if (opt.disabled) o.disabled = true
    if (opt.value === value) o.selected = true
    select.appendChild(o)
  }
  const chev = el('span', 'og-select-chev')
  chev.setAttribute('aria-hidden', 'true')
  chev.appendChild(icon('chevron'))
  wrap.append(select, chev)
  return { wrap, select }
}

function ensureStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-og-styles]')) return
  const style = document.createElement('style')
  style.setAttribute('data-og-styles', 'true')
  style.textContent = PANEL_CSS
  ;(document.head ?? document.documentElement).appendChild(style)
}

function applyThemeClass(colorScheme: string | undefined): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (!root?.classList) return
  if (colorScheme === 'light') {
    root.classList.remove('dark')
    root.classList.add('light')
  } else if (colorScheme === 'dark') {
    root.classList.remove('light')
    root.classList.add('dark')
  }
}

function supportsTopLayerExit(): boolean {
  try {
    return (
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('transition-behavior', 'allow-discrete')
    )
  } catch {
    return false
  }
}

function supportsNativeClosedBy(): boolean {
  return (
    typeof HTMLDialogElement !== 'undefined' &&
    'closedBy' in HTMLDialogElement.prototype
  )
}

function escapeAttrValue(value: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(value)
    : value.replace(/["\\]/g, '\\$&')
}

async function defaultCopyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  const prevFocus = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
  const area = document.createElement('textarea')
  try {
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    return typeof document.execCommand === 'function' && document.execCommand('copy')
  } catch {
    return false
  } finally {
    area.remove()
    prevFocus?.focus?.()
  }
}

function isPointOutsideRect(x: number, y: number, rect: DOMRect): boolean {
  return x < rect.left || x > rect.right || y < rect.top || y > rect.bottom
}

function renderBotSubMeta(sec: BotSection): HTMLSpanElement {
  const sub = el('span', 'og-bot-sub')
  const hostSpan = el('span', 'og-bot-sub-host', sec.bot.hostLabel)
  const sep1 = el('span', '', '·')
  sep1.setAttribute('aria-hidden', 'true')
  const statusSpan = el('span', 'og-bot-sub-part', getBotMetaStatus(sec))
  const sep2 = el('span', '', '·')
  sep2.setAttribute('aria-hidden', 'true')
  const countsSpan = el('span', 'og-bot-sub-part', formatBotCounts(sec.routeCount, sec.threadCount))
  sub.append(hostSpan, sep1, statusSpan, sep2, countsSpan)
  return sub
}

function isLiveListenerOn(cur: ConnectorUiSnapshot): boolean {
  if (cur.connection?.desiredState) {
    return cur.connection.desiredState === 'running'
  }
  return cur.status === 'connected' || cur.status === 'reconnecting'
}

export function mountPanel(
  root: HTMLElement,
  frameApi: OrcaFrameApiLike,
  options: MountPanelOptions = {}
): PanelHandle {
  ensureStyles()

  const now = options.now ?? (() => Date.now())
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer =
    options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
  const copyText = options.copyText ?? defaultCopyText

  let disposed = false
  let snap: ConnectorUiSnapshot | null = null
  let lastSnapJson = ''
  let loadError: string | null = null
  let sectionError: { section: ErrorSection; botId?: string | null; text: string } | null = null
  const busyKeys = new Set<string>()
  const isBusy = (key: string): boolean => busyKeys.has(key)

  let focusedBotId: string | null = options.initialBotId ?? null
  let dropdownOpen = Boolean(options.initialDropdownOpen)
  let settingsOpen = false
  let confirmDisconnect = false
  let revokeKeyOnDisconnect = false
  let accountChooserOpen = false
  let credKeyFilePath = ''
  let activeCredMode: 'create-key' | 'key-file' | 'keyless' | null = null
  let probeOpen = false
  let importFoldOpen = false
  let troubleshootOpen = false
  let howToAskOpen: boolean | null = null
  let addPersonOpen = false
  let addPersonRouteId: string | null = null
  let editingRouteId: string | null = null
  const moveDraftBotByRoute = new Map<string, string>()
  let lastMoved: LastMovedBanner | null = null
  let threadSearchOpen = Boolean(options.initialSearchOpen)
  let threadQuery = ''
  let manualProjectMode = false
  let manualProjectDraft = ''
  let manualProjectTouched = false
  let projectSearch = ''
  let showProjectPicker = false
  let importPath = ''
  let copiedKey: string | null = null
  let copyFailedKey: string | null = null
  let copyTimer: unknown = null
  let searchAnnounceTimer: unknown = null
  let closeAnimTimer: unknown = null
  let undoTickTimer: unknown = null
  let countdownTimer: unknown = null
  let announcedExpiredKey: string | null = null
  let checkStatusText: string | null = null
  let externalFallbackUrl: string | null = null
  let exportedProfileJson: string | null = null
  let pendingPointerDownOutside = false
  let lastDialogTriggerFocusId: string | null = null
  let lastGearFocusFallback: HTMLButtonElement | null = null

  const undoHoverPaused = new Set<string>()
  const undoFocusPaused = new Set<string>()

  const rootEl = el('div', 'og-root')
  root.replaceChildren(rootEl)

  // Persistent polite live region mounted before any updates (never re-created on render).
  const liveRegion = el('div', 'og-sr-only')
  liveRegion.setAttribute('role', 'status')
  liveRegion.setAttribute('aria-live', 'polite')
  liveRegion.setAttribute('aria-atomic', 'true')
  rootEl.appendChild(liveRegion)

  const mainEl = el('div', 'og-main')
  rootEl.appendChild(mainEl)

  const dialog = document.createElement('dialog')
  dialog.className = 'og-dialog'
  dialog.setAttribute('closedby', 'any')
  dialog.setAttribute('aria-labelledby', 'og-conn-title')
  const dialogCard = el('div', 'og-dialog-card')
  // Persistent polite live region INSIDE the modal dialog (root region is inert under showModal).
  const dialogLiveRegion = el('div', 'og-sr-only')
  dialogLiveRegion.setAttribute('role', 'status')
  dialogLiveRegion.setAttribute('aria-live', 'polite')
  dialogLiveRegion.setAttribute('aria-atomic', 'true')
  const dialogBody = el('div', 'og-dialog-body')
  dialogCard.append(dialogLiveRegion, dialogBody)
  dialog.appendChild(dialogCard)
  rootEl.appendChild(dialog)

  const announce = (message: string, target: 'auto' | 'root' | 'dialog' = 'auto'): void => {
    const useDialog = target === 'dialog' || (target === 'auto' && dialog.open)
    const region = useDialog ? dialogLiveRegion : liveRegion
    region.textContent = ''
    region.textContent = message
  }

  const refNow = (): number => {
    if (snap?.previewScenario) {
      if (snap.connection?.lastPullAt !== null && snap.connection?.lastPullAt !== undefined) {
        return snap.connection.lastPullAt + 12_000
      }
      if (snap.pairing) {
        return snap.pairing.expiresAt - 84_000
      }
    }
    return now()
  }

  const captureFocus = (container: HTMLElement): FocusSnapshot => {
    const active = document.activeElement as HTMLElement | null
    const inside = active && container.contains(active) ? active : null
    const focusId = inside?.getAttribute('data-focus-id') ?? null
    const inp = inside as HTMLInputElement | null
    const canSelect = Boolean(inp && (inp.tagName === 'INPUT' || inp.tagName === 'TEXTAREA'))
    const selectionStart =
      canSelect && typeof inp?.selectionStart === 'number' ? inp.selectionStart : null
    const selectionEnd =
      canSelect && typeof inp?.selectionEnd === 'number' ? inp.selectionEnd : null
    return {
      focusId,
      selectionStart,
      selectionEnd,
      scrollTop: typeof container.scrollTop === 'number' ? container.scrollTop : 0
    }
  }

  const restoreFocus = (container: HTMLElement, snapFocus: FocusSnapshot): void => {
    if (typeof container.scrollTop === 'number' && snapFocus.scrollTop > 0) {
      container.scrollTop = snapFocus.scrollTop
    }
    if (!snapFocus.focusId) return
    const target = container.querySelector<HTMLElement>(
      `[data-focus-id="${escapeAttrValue(snapFocus.focusId)}"]`
    )
    if (!target) return
    target.focus?.()
    if (snapFocus.selectionStart !== null && snapFocus.selectionEnd !== null) {
      const inp = target as HTMLInputElement
      try {
        inp.setSelectionRange?.(snapFocus.selectionStart, snapFocus.selectionEnd)
      } catch {
        // Ignore non-text input types.
      }
    }
  }

  const setError = (section: ErrorSection, text: string, botId?: string | null): void => {
    sectionError = { section, text, botId: botId ?? focusedBotId }
  }

  const clearErrorFor = (section: ErrorSection): void => {
    if (sectionError?.section === section) sectionError = null
  }

  const getSectionError = (section: ErrorSection): string | null => {
    if (!sectionError || sectionError.section !== section) return null
    if ((section === 'chats' || section === 'people') && sectionError.botId && sectionError.botId !== focusedBotId) {
      return null
    }
    return sectionError.text
  }

  const stopUndoTickIfIdle = (): void => {
    if (routeUndos.keys().length === 0 && userUndos.keys().length === 0 && undoTickTimer !== null) {
      clearTimer(undoTickTimer)
      undoTickTimer = null
    }
  }

  const syncUndoPausedUi = (kind: 'route' | 'user', key: string): void => {
    const ctrl = kind === 'route' ? routeUndos : userUndos
    const badge = mainEl.querySelector<HTMLElement>(`[data-undo-paused="${kind}:${key}"]`)
    if (badge) badge.hidden = !ctrl.isPaused(key)
  }

  const syncUndoPauseState = (kind: 'route' | 'user', key: string): void => {
    const fullKey = `${kind}:${key}`
    const ctrl = kind === 'route' ? routeUndos : userUndos
    const shouldPause = undoHoverPaused.has(fullKey) || undoFocusPaused.has(fullKey)
    if (shouldPause) {
      ctrl.pause(key)
    } else {
      ctrl.resume(key)
      ensureUndoTick()
    }
    syncUndoPausedUi(kind, key)
  }

  const reconcileDetachedUndoRows = (): void => {
    for (const fullKey of [...undoHoverPaused]) {
      const [kind, ...rest] = fullKey.split(':')
      const key = rest.join(':')
      if (!mainEl.querySelector(`[data-undo-row="${escapeAttrValue(fullKey)}"]`)) {
        undoHoverPaused.delete(fullKey)
        if (kind === 'route' || kind === 'user') syncUndoPauseState(kind, key)
      }
    }
    for (const fullKey of [...undoFocusPaused]) {
      const [kind, ...rest] = fullKey.split(':')
      const key = rest.join(':')
      if (!mainEl.querySelector(`[data-undo-row="${escapeAttrValue(fullKey)}"]`)) {
        undoFocusPaused.delete(fullKey)
        if (kind === 'route' || kind === 'user') syncUndoPauseState(kind, key)
      }
    }
  }

  const updateUndoBars = (): void => {
    const bars = rootEl.querySelectorAll<HTMLElement>('[data-undo-bar]')
    for (const bar of bars) {
      const kind = bar.getAttribute('data-undo-kind')
      const key = bar.getAttribute('data-undo-bar') ?? ''
      const frac =
        kind === 'route' ? routeUndos.remainingFraction(key) : userUndos.remainingFraction(key)
      bar.style.scale = `${frac.toFixed(3)} 1`
    }
    stopUndoTickIfIdle()
  }

  const ensureUndoTick = (): void => {
    if (undoTickTimer !== null || disposed) return
    const tick = () => {
      if (disposed) return
      undoTickTimer = null
      updateUndoBars()
      if (routeUndos.keys().length > 0 || userUndos.keys().length > 0) {
        undoTickTimer = setTimer(tick, 100)
      }
    }
    undoTickTimer = setTimer(tick, 100)
  }

  const focusFallbackAfterRemove = (section: 'chats' | 'people', hadFocus: boolean, nextFocusKey?: string | null): void => {
    if (!hadFocus) return
    if (nextFocusKey) {
      const target = mainEl.querySelector<HTMLElement>(`[data-row-focus="${escapeAttrValue(nextFocusKey)}"]`)
      if (target) {
        target.focus()
        return
      }
    }
    const addBtn = mainEl.querySelector<HTMLElement>(`[data-section-add="${section}"]`)
    if (addBtn) {
      addBtn.focus()
      return
    }
    const emptyBtn = mainEl.querySelector<HTMLElement>('.og-empty button')
    if (emptyBtn) {
      emptyBtn.focus()
      return
    }
    mainEl.querySelector<HTMLElement>('[data-bot-trigger]')?.focus()
  }

  const findAdjacentFocusKey = (list: string[], removedKey: string): string | null => {
    const idx = list.indexOf(removedKey)
    if (idx === -1) return null
    if (idx + 1 < list.length) return list[idx + 1]
    if (idx - 1 >= 0) return list[idx - 1]
    return null
  }

  const commitRouteRemoval = (routeId: string, payload: PendingRouteUndo): void => {
    if (disposed) return
    const fullKey = `route:${routeId}`
    undoHoverPaused.delete(fullKey)
    undoFocusPaused.delete(fullKey)
    const rowEl = mainEl.querySelector(`[data-undo-row="${escapeAttrValue(fullKey)}"]`)
    const active = document.activeElement
    const hadFocus = Boolean(rowEl && active && rowEl.contains(active))
    const siblingIds = (snap?.routes ?? [])
      .filter((r) => r.botId === payload.botId)
      .map((r) => r.id)
    const nextKey = findAdjacentFocusKey(siblingIds, routeId)
    void (async () => {
      try {
        const next = await frameApi.plugin.request<ConnectorUiSnapshot>('ui.removeRoute', {
          routeId
        })
        if (disposed) return
        snap = next
        lastSnapJson = JSON.stringify(next)
        if (lastMoved?.routeId === routeId) lastMoved = null
        clearErrorFor('chats')
        announce(`Removed ${payload.spaceLabel}`)
        render()
        focusFallbackAfterRemove('chats', hadFocus, nextKey ? `route:${nextKey}` : null)
      } catch (err) {
        if (disposed) return
        setError(
          'chats',
          `Could not remove ${payload.spaceLabel}: ${err instanceof Error ? err.message : String(err)}`,
          payload.botId
        )
        announce(sectionError!.text)
        render()
      } finally {
        stopUndoTickIfIdle()
      }
    })()
  }

  const commitUserRemoval = (key: string, payload: PendingUserUndo): void => {
    if (disposed) return
    const fullKey = `user:${key}`
    undoHoverPaused.delete(fullKey)
    undoFocusPaused.delete(fullKey)
    const rowEl = mainEl.querySelector(`[data-undo-row="${escapeAttrValue(fullKey)}"]`)
    const active = document.activeElement
    const hadFocus = Boolean(rowEl && active && rowEl.contains(active))
    const sectionUsers = snap
      ? buildBotSections(snap).find((s) => s.bot.id === payload.botId)?.allowedUsers ?? []
      : []
    const nextKey = findAdjacentFocusKey(
      sectionUsers.filter((u) => !u.user.isOwner).map((u) => u.key),
      key
    )
    void (async () => {
      const failures: string[] = []
      let latest: ConnectorUiSnapshot | null = null
      for (let i = 0; i < payload.occurrences.length; i++) {
        const occ = payload.occurrences[i]
        const chatLabel = payload.routeLabels[i] ?? occ.routeId
        try {
          latest = await frameApi.plugin.request<ConnectorUiSnapshot>('ui.removeAllowedUser', {
            routeId: occ.routeId,
            userId: payload.user.id
          })
        } catch (err) {
          failures.push(`${chatLabel}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      if (disposed) return
      if (latest) {
        snap = latest
        lastSnapJson = JSON.stringify(latest)
      }
      if (failures.length > 0) {
        setError(
          'people',
          `Could not remove ${payload.user.name} from ${failures.join('; ')}`,
          payload.botId
        )
        announce(sectionError!.text)
      } else {
        clearErrorFor('people')
        announce(`Removed ${payload.user.name}`)
      }
      render()
      focusFallbackAfterRemove('people', hadFocus, nextKey ? `user:${nextKey}` : null)
      stopUndoTickIfIdle()
    })()
  }

  const routeUndos = createUndoController<PendingRouteUndo>({
    graceMs: UNDO_GRACE_MS,
    now,
    setTimer,
    clearTimer,
    onCommit: commitRouteRemoval
  })

  const userUndos = createUndoController<PendingUserUndo>({
    graceMs: UNDO_GRACE_MS,
    now,
    setTimer,
    clearTimer,
    onCommit: commitUserRemoval
  })

  const applySnap = (next: ConnectorUiSnapshot): void => {
    snap = next
    lastSnapJson = JSON.stringify(next)
  }

  const request = async <T>(
    busyKey: string | null,
    fn: () => Promise<T>,
    onDone?: (val: T) => void,
    errSection?: ErrorSection
  ): Promise<void> => {
    if (busyKey) busyKeys.add(busyKey)
    loadError = null
    if (errSection) clearErrorFor(errSection)
    render()
    try {
      const result = await fn()
      if (disposed) return
      if (onDone) onDone(result)
    } catch (err) {
      if (disposed) return
      const msg = err instanceof Error ? err.message : String(err)
      if (errSection) setError(errSection, msg)
      else loadError = msg
      announce(msg)
    } finally {
      if (busyKey) busyKeys.delete(busyKey)
      if (!disposed) render()
    }
  }

  const openConnectionDialog = (): void => {
    if (disposed) return
    const active = document.activeElement as HTMLElement | null
    lastDialogTriggerFocusId = active?.getAttribute('data-focus-id') ?? null
    settingsOpen = true
    confirmDisconnect = false
    renderDialog()
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal()
      } else {
        dialog.setAttribute('open', '')
      }
    }
  }

  const closeConnectionDialog = (immediate = false, postCloseAnnouncement?: string): void => {
    if (closeAnimTimer !== null) {
      clearTimer(closeAnimTimer)
      closeAnimTimer = null
    }
    const wasOpen = settingsOpen || dialog.open
    settingsOpen = false
    confirmDisconnect = false
    checkStatusText = null
    if (!dialog.open) {
      dialog.removeAttribute('data-closing')
      if (postCloseAnnouncement) announce(postCloseAnnouncement, 'root')
      return
    }
    const finish = () => {
      closeAnimTimer = null
      dialog.removeAttribute('data-closing')
      if (dialog.open) {
        if (typeof dialog.close === 'function') dialog.close()
        else dialog.removeAttribute('open')
      }
      if (postCloseAnnouncement && !disposed) announce(postCloseAnnouncement, 'root')
      if (wasOpen && !disposed) {
        const trigger =
          (lastDialogTriggerFocusId
            ? mainEl.querySelector<HTMLElement>(
                `[data-focus-id="${escapeAttrValue(lastDialogTriggerFocusId)}"]`
              )
            : null) ??
          mainEl.querySelector<HTMLButtonElement>('[data-gear-trigger]') ??
          lastGearFocusFallback
        trigger?.focus?.()
      }
    }
    if (immediate || supportsTopLayerExit() || typeof dialog.close !== 'function') {
      finish()
    } else {
      dialog.setAttribute('data-closing', '')
      closeAnimTimer = setTimer(finish, 150)
    }
  }

  const onDialogCancel = (ev: Event) => {
    ev.preventDefault()
    if (confirmDisconnect && !isBusy('disconnect')) {
      confirmDisconnect = false
      renderDialog()
      dialogBody.querySelector<HTMLButtonElement>('[data-disconnect-trigger]')?.focus()
      return
    }
    if (isBusy('disconnect')) return
    closeConnectionDialog()
  }
  const onDialogClose = () => {
    settingsOpen = false
    confirmDisconnect = false
    checkStatusText = null
    dialog.removeAttribute('data-closing')
  }
  dialog.addEventListener('cancel', onDialogCancel)
  dialog.addEventListener('close', onDialogClose)

  // Light-dismiss fallback for browsers without native HTMLDialogElement.closedBy.
  const onDialogPointerDown = (ev: Event) => {
    if (supportsNativeClosedBy()) return
    const pe = ev as PointerEvent
    if (typeof dialogCard.getBoundingClientRect !== 'function') return
    pendingPointerDownOutside = isPointOutsideRect(
      pe.clientX,
      pe.clientY,
      dialogCard.getBoundingClientRect()
    )
  }
  const onDialogPointerUp = (ev: Event) => {
    if (supportsNativeClosedBy()) return
    if (!pendingPointerDownOutside) return
    pendingPointerDownOutside = false
    const pe = ev as PointerEvent
    if (typeof dialogCard.getBoundingClientRect !== 'function') return
    if (isPointOutsideRect(pe.clientX, pe.clientY, dialogCard.getBoundingClientRect())) {
      closeConnectionDialog()
    }
  }
  dialog.addEventListener('pointerdown', onDialogPointerDown)
  dialog.addEventListener('pointerup', onDialogPointerUp)

  // Toggle open dropdown in place without rebuilding the page (preserves click targets under pointer).
  const setDropdownOpenInPlace = (open: boolean): void => {
    dropdownOpen = open
    const trigger = mainEl.querySelector<HTMLButtonElement>('[data-bot-trigger]')
    const listbox = mainEl.querySelector<HTMLElement>('#og-bot-listbox')
    const chev = trigger?.querySelector('.og-chevron')
    if (trigger) {
      trigger.setAttribute('aria-expanded', String(open))
      trigger.classList.toggle('og-bot-selector-open', open)
      const base = trigger.getAttribute('data-aria-base')
      if (base) {
        trigger.setAttribute('aria-label', `${base}. ${open ? 'Close list' : 'Choose another bot'}`)
      }
    }
    if (chev) chev.classList.toggle('og-chevron-open', open)
    if (listbox) listbox.hidden = !open
  }

  const onDocPointerDown = (ev: Event) => {
    if (!dropdownOpen) return
    const target = ev.target as Node | null
    const wrap = mainEl.querySelector('.og-selector-wrap')
    if (wrap && target && !wrap.contains(target)) {
      setDropdownOpenInPlace(false)
    }
  }
  document.addEventListener('pointerdown', onDocPointerDown)

  const handlePairingExpired = (): void => {
    if (!snap?.pairing || snap.pairing.status !== 'listening') return
    const key = `${snap.pairing.jobId}:${snap.pairing.code}`
    snap = {
      ...snap,
      pairing: { ...snap.pairing, status: 'expired', showTroubleshoot: true }
    }
    if (announcedExpiredKey !== key) {
      announcedExpiredKey = key
      announce('Pairing code expired. Request a new code.')
    }
    render()
  }

  const ensureCountdownTimer = (): void => {
    const shouldTick = Boolean(
      snap?.pairing &&
        snap.pairing.status === 'listening' &&
        !snap.previewScenario
    )
    if (shouldTick && countdownTimer === null && !disposed) {
      const tick = () => {
        countdownTimer = null
        if (disposed || !snap?.pairing || snap.pairing.status !== 'listening') return
        const remaining = snap.pairing.expiresAt - now()
        if (remaining <= 0) {
          handlePairingExpired()
          return
        }
        const span = mainEl.querySelector('[data-pairing-countdown]')
        if (span) span.textContent = `Listening · ${formatCountdown(snap.pairing.expiresAt, now())} left`
        countdownTimer = setTimer(tick, 1000)
      }
      countdownTimer = setTimer(tick, 1000)
    } else if (!shouldTick && countdownTimer !== null) {
      clearTimer(countdownTimer)
      countdownTimer = null
    }
  }

  const renderFeedback = (
    cur: ConnectorUiSnapshot,
    dedupWith?: string | null
  ): HTMLElement | null => {
    const fb = cur.inlineFeedback
    if (!fb || (fb.tone !== 'warning' && fb.tone !== 'danger')) return null
    if (dedupWith && fb.text.trim() === dedupWith.trim()) return null
    return el('p', fb.tone === 'danger' ? 'og-err-text' : 'og-warn-text', fb.text)
  }

  const renderExternalFallback = (): HTMLElement | null => {
    if (!externalFallbackUrl) return null
    const box = el('div', 'og-copy-fallback')
    box.append(
      el('span', '', 'Open this link manually:'),
      el('span', 'og-mono-inline', externalFallbackUrl)
    )
    return box
  }

  const renderProbeSummary = (probe: RuntimeProbeResult): HTMLElement => {
    const box = el('div', 'og-modal-callout')
    const apisOk = probe.fetchAvailable && probe.cryptoAvailable && probe.childProcessAvailable

    const row = (label: string, badgeText: string, toneCls: string) => {
      const r = el('div', 'og-kv')
      r.append(el('span', 'og-muted', label), el('span', `og-badge ${toneCls}`, badgeText))
      return r
    }
    box.appendChild(
      row(`Node ${probe.nodeVersion} · ${probe.platform}`, apisOk ? 'Ready' : 'Missing', apisOk ? 'og-badge-ok' : 'og-badge-err')
    )
    box.appendChild(
      row(
        'Secrets protection',
        probe.secretsProtection,
        probe.secretsProtection === 'os-keyring' ? 'og-badge-ok' : 'og-badge-warn'
      )
    )
    box.appendChild(
      row(
        'Orca CLI',
        probe.orcaBin.resolved ? probe.orcaBin.source ?? 'Found' : 'Missing',
        probe.orcaBin.resolved ? 'og-badge-ok' : 'og-badge-err'
      )
    )
    if (probe.orcaBin.resolved) box.appendChild(el('pre', 'og-mono-block', probe.orcaBin.resolved))
    box.appendChild(
      row(
        'gcloud CLI (optional)',
        probe.gcloudBin.resolved ? probe.gcloudBin.source ?? 'Found' : 'Not found',
        probe.gcloudBin.resolved ? 'og-badge-ok' : ''
      )
    )
    if (probe.gcloudBin.resolved) box.appendChild(el('pre', 'og-mono-block', probe.gcloudBin.resolved))
    box.appendChild(
      row(
        'Bot discovery',
        probe.botList.ok
          ? `${probe.botList.botCount ?? 0} bots`
          : probe.botList.attempted
            ? 'Failed'
            : 'Skipped',
        probe.botList.ok ? 'og-badge-ok' : probe.botList.attempted ? 'og-badge-err' : ''
      )
    )
    if (probe.botList.error) box.appendChild(el('p', 'og-err-text', probe.botList.error))
    return box
  }

  const isSignInInFlight = (cur: ConnectorUiSnapshot | null): boolean =>
    isBusy('signin') || cur?.loginJob?.status === 'running'

  const renderLoginBanner = (
    cur: ConnectorUiSnapshot,
    errSection: ErrorSection,
    announceTarget: 'auto' | 'root' | 'dialog' = 'auto'
  ): HTMLElement | null => {
    if (isSignInInFlight(cur)) {
      const box = el('div', 'og-modal-callout')
      box.setAttribute('data-login-banner', 'true')
      const row = el('div', 'og-actions-between')
      const left = el('div', 'og-row-main')
      left.append(el('span', 'og-spinner'), el('span', 'og-body', 'Signing in in your browser…'))
      const cancelBtn = el(
        'button',
        'og-btn og-btn-ghost og-btn-sm',
        isBusy('cancel-signin') ? 'Cancelling…' : 'Cancel'
      )
      cancelBtn.type = 'button'
      cancelBtn.setAttribute('data-focus-id', 'cancel-signin-btn')
      cancelBtn.setAttribute('data-cancel-signin', 'true')
      cancelBtn.disabled = isBusy('cancel-signin')
      cancelBtn.addEventListener('click', () => {
        void request(
          'cancel-signin',
          () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.cancelSignIn'),
          (next) => {
            applySnap(next)
            announce('Sign-in cancelled', announceTarget)
          },
          errSection
        )
      })
      row.append(left, cancelBtn)
      box.appendChild(row)
      return box
    }
    if (cur.loginJob?.status === 'failed' && cur.loginJob.error) {
      const errEl = el('p', 'og-err-text', cur.loginJob.error)
      errEl.setAttribute('data-login-error', 'true')
      errEl.setAttribute('role', 'alert')
      return errEl
    }
    return null
  }

  const renderConsolePendingCard = (
    cur: ConnectorUiSnapshot,
    surface: 'workspace' | 'dialog'
  ): HTMLElement | null => {
    const conn = cur.connection
    if (!conn?.consolePending) return null
    const announceTarget = surface === 'dialog' ? 'dialog' : 'root'
    const box = el('div', surface === 'dialog' ? 'og-modal-callout' : 'og-card og-stack-sm')
    box.setAttribute('data-console-pending', 'true')
    const head = el('div', 'og-section-head')
    head.append(
      el('h2', 'og-h3', 'Finish Google Cloud Console setup'),
      el('span', 'og-badge og-badge-warn', 'Action needed')
    )
    box.append(
      head,
      el(
        'p',
        'og-muted',
        'Complete these values in Google Cloud Console, then verify setup before turning the listener Live.'
      )
    )
    if (conn.consoleItems?.length) {
      for (const ci of conn.consoleItems) {
        const valBlock = el('pre', 'og-mono-block', ci.value)
        valBlock.setAttribute('dir', 'ltr')
        box.append(el('span', 'og-field-label', ci.label), valBlock)
        if (ci.hint) box.appendChild(el('span', 'og-muted', ci.hint))
      }
    }
    const consoleErr = getSectionError('console')
    if (consoleErr) {
      const errNode = el('p', 'og-err-text', consoleErr)
      errNode.setAttribute('role', 'alert')
      box.appendChild(errNode)
    }
    const extFb = renderExternalFallback()
    if (extFb) box.appendChild(extFb)
    const actions = el('div', 'og-actions-end')
    if (conn.consoleUrl) {
      const openBtn = el('button', 'og-btn')
      openBtn.type = 'button'
      openBtn.setAttribute('data-focus-id', `${surface}-open-console`)
      openBtn.append(el('span', '', 'Open Console'), rtlIcon('external'))
      openBtn.addEventListener('click', () => void openExternalSafe(conn.consoleUrl!, 'console'))
      actions.appendChild(openBtn)
    }
    const verifyBtn = el(
      'button',
      'og-btn og-btn-primary',
      isBusy('verify-console') ? 'Verifying…' : 'Verify setup'
    )
    verifyBtn.type = 'button'
    verifyBtn.setAttribute('data-focus-id', `${surface}-verify-console`)
    verifyBtn.disabled = isBusy('verify-console')
    verifyBtn.addEventListener('click', () => {
      void request(
        'verify-console',
        () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.verifyConsoleSetup'),
        (next) => {
          applySnap(next)
          if (next.inlineFeedback?.tone === 'warning' || next.inlineFeedback?.tone === 'danger') {
            setError('console', next.inlineFeedback.text)
            announce(next.inlineFeedback.text, announceTarget)
          } else {
            clearErrorFor('console')
            announce(
              next.connection?.consolePending ? 'Console setup still pending' : 'Console setup verified',
              announceTarget
            )
          }
        },
        'console'
      )
    })
    actions.appendChild(verifyBtn)
    box.appendChild(actions)
    return box
  }

  const renderCredentialRecoveryCard = (
    cur: ConnectorUiSnapshot,
    surface: 'workspace' | 'dialog' | 'pairing'
  ): HTMLElement | null => {
    if (!cur.connection?.credentialMissing) return null
    const announceTarget = surface === 'dialog' ? 'dialog' : 'root'
    const credBusy = isBusy('supply-cred')
    const box = el('div', surface === 'dialog' ? 'og-modal-callout' : 'og-card og-stack-sm')
    box.setAttribute('data-credential-recovery', 'true')
    const head = el('div', 'og-section-head')
    head.append(
      el('h2', 'og-h3', 'Credential required'),
      el('span', 'og-badge og-badge-err', 'Missing')
    )
    box.append(
      head,
      el(
        'p',
        'og-muted',
        `No local credential is saved in the ${credentialStoreName(cur)} for this connection. Supply a key or switch to keyless sign-in.`
      )
    )

    const runSupply = (mode: 'create-key' | 'key-file' | 'keyless', keyFilePath?: string) => {
      if (isBusy('supply-cred')) return
      activeCredMode = mode
      void request(
        'supply-cred',
        () =>
          frameApi.plugin.request<ConnectorUiSnapshot>(
            'ui.supplyCredential',
            keyFilePath ? { mode, keyFilePath } : { mode }
          ),
        (next) => {
          activeCredMode = null
          applySnap(next)
          if (next.inlineFeedback?.tone === 'warning' || next.inlineFeedback?.tone === 'danger') {
            setError('credential', next.inlineFeedback.text)
            announce(next.inlineFeedback.text, announceTarget)
          } else {
            clearErrorFor('credential')
            if (mode === 'key-file') credKeyFilePath = ''
            announce(next.inlineFeedback?.text || 'Credential updated', announceTarget)
          }
        },
        'credential'
      ).finally(() => {
        activeCredMode = null
      })
    }

    const primaryActions = el('div', 'og-actions-end')
    const keylessBtn = el(
      'button',
      'og-btn',
      credBusy && activeCredMode === 'keyless' ? 'Switching…' : 'Use keyless'
    )
    keylessBtn.type = 'button'
    keylessBtn.setAttribute('data-focus-id', `${surface}-cred-keyless`)
    keylessBtn.setAttribute('data-cred-action', 'keyless')
    keylessBtn.disabled = credBusy
    keylessBtn.addEventListener('click', () => runSupply('keyless'))

    const createKeyBtn = el(
      'button',
      'og-btn og-btn-primary',
      credBusy && activeCredMode === 'create-key' ? 'Creating key…' : 'Create key'
    )
    createKeyBtn.type = 'button'
    createKeyBtn.setAttribute('data-focus-id', `${surface}-cred-create-key`)
    createKeyBtn.setAttribute('data-cred-action', 'create-key')
    createKeyBtn.disabled = credBusy
    createKeyBtn.addEventListener('click', () => runSupply('create-key'))
    primaryActions.append(keylessBtn, createKeyBtn)
    box.appendChild(primaryActions)

    const fileGroup = el('div', 'og-stack-sm')
    const fileInputId = `og-cred-keyfile-${surface}`
    const fileLbl = el('label', 'og-field-label', 'Service account key file path')
    fileLbl.htmlFor = fileInputId
    const fileInput = document.createElement('input')
    fileInput.id = fileInputId
    fileInput.type = 'text'
    fileInput.setAttribute('dir', 'ltr')
    fileInput.setAttribute('data-focus-id', `${surface}-cred-keyfile-input`)
    fileInput.setAttribute('data-cred-keyfile-input', 'true')
    fileInput.className = 'og-input'
    fileInput.placeholder = '/path/to/service-account-key.json'
    fileInput.value = credKeyFilePath
    const fileSubmitBtn = el(
      'button',
      'og-btn',
      credBusy && activeCredMode === 'key-file' ? 'Saving…' : 'Choose key file'
    )
    fileSubmitBtn.type = 'button'
    fileSubmitBtn.setAttribute('data-focus-id', `${surface}-cred-keyfile-submit`)
    fileSubmitBtn.setAttribute('data-cred-action', 'key-file')
    fileSubmitBtn.disabled = !credKeyFilePath.trim() || credBusy

    const submitKeyFile = () => {
      const trimmed = credKeyFilePath.trim()
      if (!trimmed || isBusy('supply-cred')) return
      runSupply('key-file', trimmed)
    }
    fileInput.addEventListener('input', () => {
      credKeyFilePath = fileInput.value
      clearErrorFor('credential')
      fileSubmitBtn.disabled = !credKeyFilePath.trim() || isBusy('supply-cred')
    })
    fileInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') submitKeyFile()
    })
    fileSubmitBtn.addEventListener('click', submitKeyFile)

    const fileAct = el('div', 'og-actions-end')
    fileAct.appendChild(fileSubmitBtn)
    fileGroup.append(fileLbl, fileInput, fileAct)
    box.appendChild(fileGroup)

    const credErr = getSectionError('credential')
    if (credErr) {
      const errNode = el('p', 'og-err-text', credErr)
      errNode.setAttribute('role', 'alert')
      box.appendChild(errNode)
    }
    return box
  }

  const runHealthFix = (
    item: HealthCheckItem,
    announceTarget: 'auto' | 'root' | 'dialog' = 'auto'
  ): void => {
    if (!item.fixAction) return
    const target = announceTarget === 'auto' ? (settingsOpen ? 'dialog' : 'root') : announceTarget
    if (item.fixAction === 'run-probe') {
      probeOpen = true
      void request(
        'probe',
        () => frameApi.plugin.request<RuntimeProbeResult>('probe.runtime', { runCli: true }),
        (probe) => {
          if (snap) applySnap({ ...snap, lastProbe: probe })
          announce('Runtime probe complete', target)
        },
        'probe'
      )
      return
    }
    if (item.fixAction === 'signin' && isSignInInFlight(snap)) return
    const busyKey = healthFixBusyKey(item.fixAction)
    const errSec: ErrorSection = item.fixAction === 'retry-host' ? 'host' : 'dialog'
    const reqOpts = item.fixAction === 'signin' ? { timeoutMs: SIGNIN_TIMEOUT_MS } : undefined
    void request(
      busyKey,
      () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.healthFix', { action: item.fixAction! }, reqOpts),
      (next) => {
        applySnap(next)
        checkStatusText = null
        if (next.inlineFeedback && (next.inlineFeedback.tone === 'warning' || next.inlineFeedback.tone === 'danger')) {
          setError(errSec, next.inlineFeedback.text)
          announce(next.inlineFeedback.text, target)
        } else {
          clearErrorFor(errSec)
          announce(next.health?.allPassed ? 'All checks passed' : 'Health check updated', target)
        }
      },
      errSec
    )
  }

  const renderHimmesSection = (cur: ConnectorUiSnapshot): HTMLElement => {
    const imp = cur.importState!
    const det = imp.himmesDetected!
    const sec = el('div', 'og-dialog-section')
    const head = el('div', 'og-section-head')
    head.append(el('h2', 'og-h3', 'Imported from himmes'), el('span', 'og-badge og-badge-warn', 'Paused'))
    sec.appendChild(head)
    sec.appendChild(
      el(
        'p',
        'og-muted',
        `Detected "${det.subscription}" on ${det.project}. Resuming directly may drop or split messages between himmes and Orca.`
      )
    )

    const fieldset = document.createElement('fieldset')
    fieldset.className = 'og-stack-sm'
    fieldset.appendChild(el('legend', 'og-sr-only', 'Migration mode'))

    const group = el('div', 'og-radio-group')
    const choices: Array<{ value: 'coexist' | 'takeover'; title: string; desc: string }> = [
      {
        value: 'coexist',
        title: 'Coexist safely (Recommended)',
        desc: 'Separate pull subscription for separate Spaces on the same topic.'
      },
      {
        value: 'takeover',
        title: 'Take over from himmes',
        desc: 'Stop the himmes listener first so only Orca pulls this subscription.'
      }
    ]
    for (const choice of choices) {
      const selected = imp.himmesStrategy === choice.value
      const label = el('label', `og-radio${selected ? ' og-radio-on' : ''}`)
      const input = document.createElement('input')
      input.type = 'radio'
      input.name = 'og-himmes-strategy'
      input.value = choice.value
      input.checked = selected
      input.className = 'og-radio-input'
      input.setAttribute('data-focus-id', `himmes-radio-${choice.value}`)
      input.addEventListener('change', () => {
        if (!input.checked) return
        void request(
          'himmes',
          () =>
            frameApi.plugin.request<ConnectorUiSnapshot>('ui.setHimmesStrategy', {
              strategy: choice.value,
              takeoverConfirmed: false
            }),
          (next) => {
            applySnap(next)
            announce(`Selected ${choice.title}`, 'dialog')
          },
          'dialog'
        )
      })
      const dot = el('span', `og-radio-dot${selected ? ' og-radio-dot-on' : ''}`)
      dot.setAttribute('aria-hidden', 'true')
      const copy = el('div', 'og-row-copy')
      copy.append(el('span', 'og-strong', choice.title), el('span', 'og-muted', choice.desc))
      label.append(input, dot, copy)
      group.appendChild(label)
    }
    fieldset.appendChild(group)
    sec.appendChild(fieldset)

    if (imp.himmesStrategy === 'takeover') {
      const checkLabel = el('label', 'og-check-label')
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = imp.takeoverConfirmed
      cb.setAttribute('data-focus-id', 'himmes-takeover-cb')
      cb.addEventListener('change', () => {
        void request(
          'himmes',
          () =>
            frameApi.plugin.request<ConnectorUiSnapshot>('ui.setHimmesStrategy', {
              strategy: 'takeover',
              takeoverConfirmed: cb.checked
            }),
          (next) => {
            applySnap(next)
          },
          'dialog'
        )
      })
      checkLabel.append(cb, el('span', '', 'I stopped the himmes listener and disabled its auto-restart'))
      sec.appendChild(checkLabel)
    }

    const importedRoute = cur.routes[0]
    if (importedRoute) {
      const kv = el('div', 'og-kv')
      kv.appendChild(el('span', 'og-muted', 'Imported route'))
      const routeWrap = el('span', 'og-kv-route')
      const targetBot = cur.bots.find((b) => b.id === importedRoute.botId)
      routeWrap.appendChild(
        renderAvatar(targetBot?.avatar, importedRoute.botId, importedRoute.botName, 'sm')
      )
      const val = el('span', 'og-kv-value')
      val.append(
        document.createTextNode(`${importedRoute.spaceLabel} `),
        rtlArrow(),
        document.createTextNode(` ${importedRoute.botName}`)
      )
      routeWrap.appendChild(val)
      kv.appendChild(routeWrap)
      sec.appendChild(kv)
    }

    const needsSignInForHimmes = !cur.gcloudSignedInAccount || cur.preflight.state === 'signed-out'
    const signInBusy = isSignInInFlight(cur)
    if (needsSignInForHimmes) {
      const signInBox = el('div', 'og-modal-callout')
      signInBox.appendChild(
        el(
          'p',
          'og-warn-text',
          cur.gcloudSignedInAccount
            ? 'Google Cloud session expired. Sign in again to continue.'
            : 'Sign in to Google Cloud to create the coexistence subscription.'
        )
      )
      const siAct = el('div', 'og-actions-end')
      const siBtn = el('button', 'og-btn og-btn-primary')
      siBtn.type = 'button'
      siBtn.setAttribute('data-focus-id', 'himmes-signin-btn')
      siBtn.disabled = signInBusy
      siBtn.append(
        el(
          'span',
          '',
          signInBusy ? 'Signing in…' : cur.gcloudSignedInAccount ? 'Sign in again' : 'Sign in with Google'
        ),
        rtlIcon('external')
      )
      siBtn.addEventListener('click', () => {
        if (isSignInInFlight(snap)) return
        void request(
          'signin',
          () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.gcloudSignIn', undefined, { timeoutMs: SIGNIN_TIMEOUT_MS }),
          (next) => {
            applySnap(next)
            if (next.inlineFeedback?.tone === 'danger' || next.inlineFeedback?.tone === 'warning') {
              setError('dialog', next.inlineFeedback.text)
              announce(next.inlineFeedback.text, 'dialog')
            } else if (next.gcloudSignedInAccount) {
              clearErrorFor('dialog')
              announce(`Signed in as ${next.gcloudSignedInAccount}`, 'dialog')
            }
          },
          'dialog'
        )
      })
      siAct.appendChild(siBtn)
      signInBox.appendChild(siAct)
      sec.appendChild(signInBox)
    }

    const himmesLoginBanner = renderLoginBanner(cur, 'dialog', 'dialog')
    if (himmesLoginBanner) sec.appendChild(himmesLoginBanner)

    const blocksResumeForSignIn =
      needsSignInForHimmes && (imp.himmesStrategy === 'coexist' || cur.connection?.authMode === 'keyless')
    const canResume =
      (imp.himmesStrategy === 'coexist' && !blocksResumeForSignIn) ||
      (imp.himmesStrategy === 'takeover' && imp.takeoverConfirmed && !blocksResumeForSignIn)
    if (!canResume && imp.himmesStrategy === 'takeover' && !imp.takeoverConfirmed) {
      sec.appendChild(el('p', 'og-muted', 'Confirm himmes is stopped first'))
    }
    const dlgErr = getSectionError('dialog')
    if (dlgErr) sec.appendChild(el('p', 'og-err-text', dlgErr))
    const fbNode = renderFeedback(cur, dlgErr)
    if (fbNode) sec.appendChild(fbNode)

    const actions = el('div', 'og-actions-end')
    const keepBtn = el('button', 'og-btn og-btn-ghost', 'Keep paused')
    keepBtn.type = 'button'
    keepBtn.setAttribute('data-focus-id', 'himmes-keep-paused')
    keepBtn.addEventListener('click', () => closeConnectionDialog())

    const resumeBtn = el(
      'button',
      'og-btn og-btn-primary',
      isBusy('toggle')
        ? 'Resuming…'
        : imp.himmesStrategy === 'coexist'
          ? 'Create & resume'
          : 'Take over & resume'
    )
    resumeBtn.type = 'button'
    resumeBtn.setAttribute('data-focus-id', 'himmes-resume')
    resumeBtn.disabled = !canResume || isBusy('toggle') || isBusy('himmes') || signInBusy
    resumeBtn.addEventListener('click', () => {
      void request(
        'toggle',
        () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.toggleListener', { active: true }),
        (next) => {
          applySnap(next)
          if (!isHimmesListenerLocked(next) && next.status !== 'paused' && isLiveListenerOn(next)) {
            closeConnectionDialog(false, 'Listener active')
          } else if (next.inlineFeedback) {
            if (next.inlineFeedback.tone === 'warning' || next.inlineFeedback.tone === 'danger') {
              setError('dialog', next.inlineFeedback.text)
            }
            announce(next.inlineFeedback.text, 'dialog')
          }
        },
        'dialog'
      )
    })
    actions.append(keepBtn, resumeBtn)
    sec.appendChild(actions)
    return sec
  }

  const renderDialog = (): void => {
    const focusSnap = captureFocus(dialogCard)
    dialogBody.replaceChildren()
    const head = el('div', 'og-dialog-head')
    const title = el('h1', 'og-dialog-title', 'Connection')
    title.id = 'og-conn-title'
    const closeBtn = el('button', 'og-icon-btn')
    closeBtn.type = 'button'
    closeBtn.setAttribute('data-focus-id', 'dialog-close')
    closeBtn.setAttribute('aria-label', 'Close Connection settings')
    closeBtn.appendChild(icon('close'))
    closeBtn.addEventListener('click', () => closeConnectionDialog())
    head.append(title, closeBtn)
    dialogBody.appendChild(head)

    if (!snap?.connection) {
      dialogBody.appendChild(el('p', 'og-muted', 'No Google Chat connection configured yet.'))
      restoreFocus(dialogCard, focusSnap)
      return
    }
    const cur = snap
    const conn = cur.connection!

    const himmesActive =
      cur.importState?.source === 'himmes' &&
      cur.status === 'paused' &&
      Boolean(cur.importState.himmesDetected)
    if (himmesActive) {
      dialogBody.appendChild(renderHimmesSection(cur))
      restoreFocus(dialogCard, focusSnap)
      return
    }

    // Q5: Auth failure recovery callout above App & host.
    const authFail = cur.health?.items.find((i) => i.id === 'auth' && i.status === 'fail')
    const anyFail = Boolean(cur.health?.items.some((i) => i.status === 'fail'))
    if (authFail) {
      const callout = el('div', 'og-modal-callout')
      callout.append(el('h2', 'og-h3', authFail.label), el('p', 'og-muted', authFail.detail))
      const dlgErr = getSectionError('dialog')
      if (dlgErr) callout.appendChild(el('p', 'og-err-text', dlgErr))
      if (authFail.fixAction) {
        const actions = el('div', 'og-actions-end')
        const fixBtn = el('button', 'og-btn og-btn-primary')
        fixBtn.type = 'button'
        fixBtn.setAttribute('data-focus-id', 'dialog-auth-fix')
        const fixBusy =
          authFail.fixAction === 'signin'
            ? isSignInInFlight(cur)
            : isBusy(healthFixBusyKey(authFail.fixAction))
        fixBtn.disabled = fixBusy
        fixBtn.append(
          el(
            'span',
            '',
            fixBusy
              ? healthFixBusyLabel(authFail.fixAction)
              : authFail.fixLabel ?? healthFixDefaultLabel(authFail.fixAction)
          )
        )
        if (authFail.fixAction === 'signin') fixBtn.appendChild(rtlIcon('external'))
        fixBtn.addEventListener('click', () => runHealthFix(authFail, 'dialog'))
        actions.appendChild(fixBtn)
        callout.appendChild(actions)
      }
      dialogBody.appendChild(callout)
    }

    const dlgLoginBanner = renderLoginBanner(cur, 'dialog', 'dialog')
    if (dlgLoginBanner) dialogBody.appendChild(dlgLoginBanner)

    const dlgConsolePending = renderConsolePendingCard(cur, 'dialog')
    if (dlgConsolePending) dialogBody.appendChild(dlgConsolePending)

    const dlgCredRecovery = renderCredentialRecoveryCard(cur, 'dialog')
    if (dlgCredRecovery) dialogBody.appendChild(dlgCredRecovery)

    // App & host
    const appSec = el('div', 'og-dialog-section')
    const appHead = el('div', 'og-section-head')
    appHead.append(
      el('h2', 'og-eyebrow', 'App & host'),
      el(
        'span',
        'og-badge',
        conn.authMode === 'keyless' ? 'Keyless sign-in' : `Saved in ${credentialStoreName(cur)}`
      )
    )
    appSec.appendChild(appHead)
    const addKv = (parent: HTMLElement, k: string, v: string, mono = false) => {
      const kv = el('div', 'og-kv')
      const valEl = el('span', mono ? 'og-mono' : 'og-kv-value', v)
      if (mono) valEl.setAttribute('dir', 'ltr')
      kv.append(el('span', 'og-muted', k), valEl)
      parent.appendChild(kv)
    }
    addKv(appSec, 'Chat app', conn.appDisplayName)
    addKv(appSec, 'Listener host', conn.hostMachineLabel)
    addKv(appSec, 'Project ID', conn.projectId, true)
    if (conn.projectNumber) addKv(appSec, 'Project number', conn.projectNumber, true)
    dialogBody.appendChild(appSec)

    // Capabilities (consolidated Approvals: In Orca + SR-only state words)
    const capSec = el('div', 'og-dialog-section')
    capSec.appendChild(el('h2', 'og-eyebrow', 'Capabilities'))
    const caps = el('div', 'og-caps-wrap')
    const replyBadge = el(
      'span',
      conn.capabilities.replies === 'active'
        ? 'og-badge'
        : conn.capabilities.replies === 'error'
          ? 'og-badge og-badge-err'
          : 'og-badge'
    )
    if (conn.capabilities.replies === 'active') {
      const c = icon('check')
      c.classList.add('og-check-ico')
      replyBadge.append(c, document.createTextNode('Replies'), el('span', 'og-sr-only', ' (active)'))
    } else {
      replyBadge.textContent = conn.capabilities.replies === 'error' ? 'Replies: Error' : 'Replies: Paused'
    }
    const decBadge = el(
      'span',
      'og-badge',
      conn.capabilities.decisions === 'interactive' ? 'Approvals: Interactive' : 'Approvals: In Orca'
    )
    const proBadge = el('span', 'og-badge')
    if (conn.capabilities.proactive === 'ready') {
      const c = icon('check')
      c.classList.add('og-check-ico')
      proBadge.append(c, document.createTextNode('Proactive'), el('span', 'og-sr-only', ' (ready)'))
    } else {
      proBadge.textContent = 'Proactive: Unavailable'
    }
    caps.append(replyBadge, decBadge, proBadge)
    capSec.appendChild(caps)
    dialogBody.appendChild(capSec)

    // Health checks
    const healthSec = el('div', 'og-dialog-section')
    const healthHead = el('div', 'og-section-head')
    const healthTitleRow = el('div', 'og-section-title-row')
    healthTitleRow.appendChild(el('h2', 'og-eyebrow', 'Health checks'))
    if (cur.health) {
      const passedCount = cur.health.items.filter((i) => i.status === 'pass').length
      const totalCount = cur.health.items.length
      const alertCount = totalCount - passedCount
      healthTitleRow.appendChild(
        el(
          'span',
          `og-badge ${cur.health.allPassed ? 'og-badge-ok' : anyFail ? 'og-badge-err' : 'og-badge-warn'}`,
          cur.health.allPassed
            ? `${passedCount}/${totalCount} Pass`
            : `${passedCount}/${totalCount} Pass · ${alertCount} ${alertCount === 1 ? 'alert' : 'alerts'}`
        )
      )
    }
    const checkBtn = el('button', 'og-btn og-btn-ghost og-btn-sm')
    checkBtn.type = 'button'
    checkBtn.setAttribute('data-focus-id', 'dialog-check-btn')
    checkBtn.setAttribute('aria-label', 'Check connection')
    checkBtn.disabled = isBusy('check')
    checkBtn.append(icon('refresh'), el('span', '', isBusy('check') ? 'Checking…' : 'Check connection'))
    checkBtn.addEventListener('click', () => {
      void request(
        'check',
        () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.runCheck'),
        (next) => {
          applySnap(next)
          checkStatusText = next.health?.allPassed
            ? 'All checks passed'
            : 'Some checks need attention'
          announce(checkStatusText, 'dialog')
        },
        'dialog'
      )
    })
    healthHead.append(healthTitleRow, checkBtn)
    healthSec.appendChild(healthHead)
    if (checkStatusText && cur.health?.allPassed) {
      healthSec.appendChild(el('p', 'og-muted', checkStatusText))
    }
    if (!authFail) {
      const dlgErr = getSectionError('dialog')
      if (dlgErr) healthSec.appendChild(el('p', 'og-err-text', dlgErr))
    }
    const hostErr = getSectionError('host')
    if (hostErr) healthSec.appendChild(el('p', 'og-err-text', hostErr))

    if (cur.health) {
      for (const item of cur.health.items) {
        const kv = el('div', 'og-kv')
        kv.appendChild(el('span', 'og-body', item.label))
        if (item.status === 'pass') {
          const ok = el('span', 'og-check-pass')
          const c = icon('check')
          c.classList.add('og-check-ico')
          const detailLow = item.detail.toLowerCase()
          const qualifier = detailLow.includes('paused')
            ? ' (paused)'
            : detailLow.includes('skipped')
              ? ' (skipped)'
              : ''
          ok.append(c, document.createTextNode(`Pass${qualifier}`))
          kv.appendChild(ok)
        } else {
          kv.appendChild(
            el(
              'span',
              `og-badge ${item.status === 'fail' ? 'og-badge-err' : 'og-badge-warn'}`,
              item.status === 'fail' ? 'Fail' : 'Warn'
            )
          )
        }
        healthSec.appendChild(kv)
        if (item.status !== 'pass' && !(authFail && item.id === 'auth')) {
          healthSec.appendChild(el('p', 'og-muted', item.detail))
          if (item.fixAction) {
            const act = el('div', 'og-actions-end')
            const fixBusy =
              item.fixAction === 'signin'
                ? isSignInInFlight(cur)
                : isBusy(healthFixBusyKey(item.fixAction))
            const fBtn = el(
              'button',
              'og-btn og-btn-sm',
              fixBusy
                ? healthFixBusyLabel(item.fixAction)
                : item.fixLabel ?? healthFixDefaultLabel(item.fixAction)
            )
            fBtn.type = 'button'
            fBtn.setAttribute('data-focus-id', `dialog-fix-${item.id}`)
            fBtn.disabled = fixBusy
            fBtn.addEventListener('click', () => runHealthFix(item, 'dialog'))
            act.appendChild(fBtn)
            healthSec.appendChild(act)
          }
        }
      }
    } else {
      healthSec.appendChild(el('p', 'og-muted', 'Run Check connection to verify credentials, permissions, and membership.'))
    }
    dialogBody.appendChild(healthSec)

    // Runtime probe disclosure
    const probeFold = document.createElement('details')
    probeFold.className = 'og-probe-fold'
    probeFold.open = probeOpen
    probeFold.addEventListener('toggle', () => {
      probeOpen = probeFold.open
    })
    const probeSum = document.createElement('summary')
    probeSum.setAttribute('data-focus-id', 'dialog-probe-summary')
    const chevWrap = el('span', 'og-disclosure-chev')
    chevWrap.setAttribute('aria-hidden', 'true')
    chevWrap.appendChild(icon('chevron'))
    probeSum.append(el('span', '', 'Runtime probe'), chevWrap)
    const probeBody = el('div', 'og-fold-body')
    probeBody.appendChild(
      el(
        'p',
        '',
        `Checks Node APIs, ${credentialStoreName(cur)} status, Orca CLI, gcloud CLI, and bot discovery on click.`
      )
    )
    if (cur.lastProbe) probeBody.appendChild(renderProbeSummary(cur.lastProbe))
    const probeErr = getSectionError('probe')
    if (probeErr) probeBody.appendChild(el('p', 'og-err-text', probeErr))
    const probeActions = el('div', 'og-actions-end')
    const runProbeBtn = el('button', 'og-btn', isBusy('probe') ? 'Probing…' : 'Run probe')
    runProbeBtn.type = 'button'
    runProbeBtn.setAttribute('data-focus-id', 'dialog-run-probe')
    runProbeBtn.disabled = isBusy('probe')
    runProbeBtn.addEventListener('click', () => {
      probeOpen = true
      void request(
        'probe',
        () => frameApi.plugin.request<RuntimeProbeResult>('probe.runtime', { runCli: true }),
        (probe) => {
          if (snap) applySnap({ ...snap, lastProbe: probe })
          announce('Runtime probe complete', 'dialog')
        },
        'probe'
      )
    })
    probeActions.appendChild(runProbeBtn)
    probeBody.appendChild(probeActions)
    probeFold.append(probeSum, probeBody)
    dialogBody.appendChild(probeFold)

    // Export setup profile
    const exportSec = el('div', 'og-dialog-section')
    const exportRow = el('div', 'og-actions-between')
    const exportBtn = el('button', 'og-btn', isBusy('export') ? 'Exporting…' : 'Export profile')
    exportBtn.type = 'button'
    exportBtn.setAttribute('data-focus-id', 'dialog-export-btn')
    exportBtn.disabled = isBusy('export')
    exportBtn.addEventListener('click', () => {
      void request(
        'export',
        async () => {
          const exported = await frameApi.plugin.request<{ suggestedName: string; json: string }>('ui.exportProfile')
          if (frameApi.files?.saveAs) {
            exportedProfileJson = null
            const saved = await frameApi.files.saveAs({
              suggestedName: exported.suggestedName,
              mimeType: 'application/json',
              data: exported.json
            })
            return saved.status === 'saved' ? 'Setup profile saved' : 'Export cancelled'
          }
          exportedProfileJson = exported.json
          return 'Profile ready to copy'
        },
        (msg) => announce(msg, 'dialog'),
        'export'
      )
    })
    exportRow.append(el('span', 'og-muted', 'Shareable without credentials'), exportBtn)
    exportSec.appendChild(exportRow)
    const oneListenerWarn = el(
      'p',
      'og-warn-text',
      'Only one host can pull from a subscription at a time — do not run two hosts on the same subscription.'
    )
    oneListenerWarn.setAttribute('data-export-warning', 'true')
    exportSec.appendChild(oneListenerWarn)
    const expErr = getSectionError('export')
    if (expErr) exportSec.appendChild(el('p', 'og-err-text', expErr))
    if (exportedProfileJson) {
      const fb = el('div', 'og-copy-fallback')
      fb.append(
        el('span', '', 'File save is unavailable here. Copy the credential-free JSON:'),
        el('pre', 'og-mono-block', exportedProfileJson)
      )
      exportSec.appendChild(fb)
    }
    dialogBody.appendChild(exportSec)

    // Disconnect (consequential — inline role="group" with Cancel-first focus & Escape guard)
    const discSec = el('div', 'og-dialog-section og-disconnect-zone')
    if (!confirmDisconnect) {
      const discActions = el('div', 'og-actions-end')
      const discBtn = el('button', 'og-btn og-btn-danger-ghost', `Disconnect ${conn.appDisplayName}`)
      discBtn.type = 'button'
      discBtn.setAttribute('data-focus-id', 'dialog-disconnect-trigger')
      discBtn.setAttribute('data-disconnect-trigger', 'true')
      discBtn.addEventListener('click', () => {
        confirmDisconnect = true
        revokeKeyOnDisconnect = false
        renderDialog()
        dialogBody.querySelector<HTMLButtonElement>('[data-disconnect-cancel]')?.focus()
      })
      discActions.appendChild(discBtn)
      discSec.appendChild(discActions)
    } else {
      const confirmBox = el('div', 'og-modal-callout')
      confirmBox.setAttribute('role', 'group')
      confirmBox.setAttribute('data-disconnect-confirm', 'true')
      confirmBox.setAttribute('aria-labelledby', 'og-disc-title')
      confirmBox.setAttribute('aria-describedby', 'og-disc-desc')
      const dt = el('h2', 'og-h3', `Disconnect ${conn.appDisplayName}?`)
      dt.id = 'og-disc-title'
      const count = cur.routes.length
      const desc = el(
        'p',
        'og-muted',
        `Removes ${count} paired ${count === 1 ? 'conversation' : 'conversations'}, thread links, and local ${credentialStoreName(cur)} credentials. Cannot be undone.`
      )
      desc.id = 'og-disc-desc'
      const remainingNote = el(
        'p',
        'og-muted',
        `Google Cloud resources in ${conn.projectId} (Pub/Sub topic, subscription, service account, IAM bindings, and Chat app) remain until removed in Google Cloud.`
      )
      remainingNote.setAttribute('data-disconnect-gcp-note', 'true')
      const discErr = getSectionError('disconnect')
      const btns = el('div', 'og-actions-end')
      const cancelBtn = el('button', 'og-btn og-btn-ghost', 'Cancel')
      cancelBtn.type = 'button'
      cancelBtn.setAttribute('data-focus-id', 'dialog-disconnect-cancel')
      cancelBtn.setAttribute('data-disconnect-cancel', 'true')
      cancelBtn.setAttribute('aria-describedby', 'og-disc-desc')
      cancelBtn.disabled = isBusy('disconnect')
      cancelBtn.addEventListener('click', () => {
        confirmDisconnect = false
        revokeKeyOnDisconnect = false
        renderDialog()
        dialogBody.querySelector<HTMLButtonElement>('[data-disconnect-trigger]')?.focus()
      })
      const confirmBtn = el(
        'button',
        'og-btn og-btn-danger-solid',
        isBusy('disconnect') ? 'Disconnecting…' : `Disconnect ${conn.appDisplayName}`
      )
      confirmBtn.type = 'button'
      confirmBtn.setAttribute('data-focus-id', 'dialog-disconnect-confirm')
      confirmBtn.disabled = isBusy('disconnect')
      confirmBtn.addEventListener('click', () => {
        const disconnectInput = conn.keyOwnedByPlugin ? { revokeKey: revokeKeyOnDisconnect } : undefined
        void request(
          'disconnect',
          () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.disconnect', disconnectInput),
          (next) => {
            applySnap(next)
            focusedBotId = null
            confirmDisconnect = false
            revokeKeyOnDisconnect = false
            exportedProfileJson = null
            closeConnectionDialog(true, `Disconnected ${conn.appDisplayName}`)
          },
          'disconnect'
        )
      })
      btns.append(cancelBtn, confirmBtn)
      confirmBox.append(dt, desc)
      if (conn.keyId) {
        const keyRow = el('div', 'og-kv')
        const keyVal = el('span', 'og-mono', conn.keyId)
        keyVal.setAttribute('dir', 'ltr')
        keyVal.setAttribute('data-disconnect-key-id', 'true')
        keyRow.append(el('span', 'og-muted', 'Service account key ID'), keyVal)
        confirmBox.appendChild(keyRow)
      }
      if (conn.keyOwnedByPlugin) {
        const revokeLbl = el('label', 'og-check-label')
        const revokeCb = document.createElement('input')
        revokeCb.type = 'checkbox'
        revokeCb.checked = revokeKeyOnDisconnect
        revokeCb.disabled = isBusy('disconnect')
        revokeCb.setAttribute('data-focus-id', 'dialog-disconnect-revoke-cb')
        revokeCb.setAttribute('data-disconnect-revoke-cb', 'true')
        revokeCb.addEventListener('change', () => {
          revokeKeyOnDisconnect = revokeCb.checked
        })
        revokeLbl.append(revokeCb, el('span', '', 'Also revoke plugin-created key in Google Cloud'))
        confirmBox.appendChild(revokeLbl)
      }
      confirmBox.appendChild(remainingNote)
      if (discErr) confirmBox.appendChild(el('p', 'og-err-text', discErr))
      confirmBox.appendChild(btns)
      discSec.appendChild(confirmBox)
    }
    dialogBody.appendChild(discSec)
    restoreFocus(dialogCard, focusSnap)
  }

  const startPairing = (
    mode: 'dm' | 'space',
    botId?: string,
    opts?: { intent?: 'pair' | 'add-person'; targetRouteId?: string; errSection?: ErrorSection }
  ): void => {
    addPersonOpen = false
    const errSection: ErrorSection = opts?.errSection ?? 'pairing'
    void request(
      'pair',
      () =>
        frameApi.plugin.request<ConnectorUiSnapshot>('ui.startPairing', {
          mode,
          ...(botId ? { botId } : {}),
          ...(opts?.intent ? { intent: opts.intent } : {}),
          ...(opts?.targetRouteId ? { targetRouteId: opts.targetRouteId } : {})
        }),
      (next) => {
        applySnap(next)
        if (next.inlineFeedback?.tone === 'warning' || next.inlineFeedback?.tone === 'danger') {
          setError(errSection, next.inlineFeedback.text, botId)
          announce(next.inlineFeedback.text)
          return
        }
        announcedExpiredKey = null
        copiedKey = null
        copyFailedKey = null
        announce('Pairing started')
      },
      errSection
    )
  }

  const openExternalSafe = async (url: string, errSection: ErrorSection = 'pairing'): Promise<void> => {
    try {
      if (!frameApi.shell?.openExternal) {
        externalFallbackUrl = url
        announce('Open link manually')
        render()
        return
      }
      const res = await frameApi.shell.openExternal(url)
      if (res && res.opened === false) {
        externalFallbackUrl = url
        announce(res.reason || 'Could not open link automatically')
        render()
        return
      }
      externalFallbackUrl = null
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      externalFallbackUrl = url
      setError(errSection, msg)
      announce(msg)
      render()
    }
  }

  const renderTopHeader = (cur: ConnectorUiSnapshot, isConnectedSurface: boolean): HTMLElement => {
    const wrap = el('div', 'og-header-wrap')
    const header = el('div', 'og-header')
    const titleGroup = el('div', 'og-title-group')
    const h1 = el('h1', 'og-h2', 'Google Chat')
    const badge = statusMeta(cur.status)
    titleGroup.append(h1, el('span', badge.cls, badge.label))
    header.appendChild(titleGroup)

    if (isConnectedSurface) {
      const actions = el('div', 'og-header-actions')
      const attn = hasConnectionAttention(cur)
      const himmesLocked = isHimmesListenerLocked(cur)
      const consoleLocked = isConsolePendingLocked(cur)

      const gearWrap = el('div', 'og-gear-wrap')
      const gearBtn = el('button', 'og-icon-btn')
      gearBtn.type = 'button'
      gearBtn.setAttribute('data-gear-trigger', 'true')
      gearBtn.setAttribute('data-focus-id', 'top-gear')
      gearBtn.setAttribute('aria-haspopup', 'dialog')
      gearBtn.setAttribute(
        'aria-label',
        himmesLocked
          ? 'Connection settings (paused import)'
          : consoleLocked
            ? 'Connection settings (Console setup pending)'
            : attn === 'error'
              ? 'Connection settings (needs attention)'
              : attn === 'warn'
                ? 'Connection settings (warning)'
                : 'Connection settings'
      )
      gearBtn.appendChild(icon('gear'))
      gearBtn.addEventListener('click', () => openConnectionDialog())
      lastGearFocusFallback = gearBtn
      gearWrap.appendChild(gearBtn)
      if (attn) {
        const attnBadge = el('span', `og-gear-badge ${attn === 'error' ? 'og-gear-badge-err' : 'og-gear-badge-warn'}`)
        attnBadge.setAttribute('aria-hidden', 'true')
        attnBadge.appendChild(icon('alert', true))
        gearWrap.appendChild(attnBadge)
      }

      const isOn = isLiveListenerOn(cur)
      const lockLiveToggle = himmesLocked || (consoleLocked && !isOn)
      const switchBtn = el('button', `og-switch-btn${lockLiveToggle ? ' og-is-disabled' : ''}`)
      switchBtn.type = 'button'
      switchBtn.setAttribute('data-focus-id', 'top-listener-switch')
      switchBtn.setAttribute('role', 'switch')
      switchBtn.setAttribute('aria-checked', String(isOn))
      switchBtn.setAttribute(
        'aria-label',
        himmesLocked
          ? 'Google Chat listener (locked until import is resolved)'
          : consoleLocked && !isOn
            ? 'Google Chat listener (locked until Console setup is verified)'
            : 'Google Chat listener (global)'
      )
      switchBtn.disabled = isBusy('toggle') || lockLiveToggle
      const track = el('span', `og-switch-track${isOn ? ' og-switch-track-on' : ''}`)
      track.setAttribute('aria-hidden', 'true')
      track.appendChild(el('span', 'og-switch-thumb'))
      switchBtn.append(
        el('span', '', isBusy('toggle') ? '…' : isOn ? 'On' : 'Off'),
        track
      )
      switchBtn.addEventListener('click', () => {
        const desiredNext = !isOn
        void request(
          'toggle',
          () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.toggleListener', { active: desiredNext }),
          (next) => {
            applySnap(next)
            if (next.inlineFeedback?.tone === 'warning' || next.inlineFeedback?.tone === 'danger') {
              setError('listener', next.inlineFeedback.text)
              announce(next.inlineFeedback.text)
            } else {
              clearErrorFor('listener')
              announce(isLiveListenerOn(next) ? 'Listener active' : 'Listener paused')
            }
          },
          'listener'
        )
      })

      actions.append(gearWrap, switchBtn)
      header.appendChild(actions)
      wrap.appendChild(header)
      const listenerErr = getSectionError('listener')
      if (listenerErr) {
        const errNode = el('p', 'og-err-text', listenerErr)
        errNode.setAttribute('role', 'alert')
        errNode.setAttribute('data-listener-error', 'true')
        wrap.appendChild(errNode)
      }
      if (himmesLocked) {
        const lockRow = el('div', 'og-actions-between')
        lockRow.appendChild(el('p', 'og-muted', 'Listener locked until import is resolved.'))
        const openBtn = el('button', 'og-btn og-btn-ghost og-btn-sm', 'Open settings')
        openBtn.type = 'button'
        openBtn.setAttribute('data-focus-id', 'himmes-open-settings')
        openBtn.addEventListener('click', () => openConnectionDialog())
        lockRow.appendChild(openBtn)
        wrap.appendChild(lockRow)
      } else if (consoleLocked && !isOn) {
        const lockNote = el(
          'p',
          'og-muted',
          'Listener cannot go Live until Google Cloud Console setup is verified.'
        )
        lockNote.setAttribute('data-console-lock-note', 'true')
        wrap.appendChild(lockNote)
      }
    } else {
      header.appendChild(el('span', 'og-step-pill', `Step ${cur.setupStep} of 3`))
      wrap.appendChild(header)
    }

    return wrap
  }

  const renderRuntimeFooter = (cur: ConnectorUiSnapshot): HTMLElement => {
    const conn = cur.connection!
    const footerText =
      cur.status === 'paused'
        ? conn.lastPullAt
          ? `Paused · Last pull ${formatRelativeTime(conn.lastPullAt, refNow())} · Runs while Orca is open`
          : 'Paused · Runs while Orca is open'
        : cur.status === 'reconnecting'
          ? conn.lastPullAt
            ? `Chat stream live · Last pull ${formatRelativeTime(conn.lastPullAt, refNow())} · Runs while Orca is open`
            : 'Chat stream live · Runs while Orca is open'
          : cur.status === 'error'
            ? conn.lastPullAt
              ? `Last pull ${formatRelativeTime(conn.lastPullAt, refNow())} · Runs while Orca is open`
              : 'Runs while Orca is open'
            : conn.lastPullAt
              ? `Live · Last pull ${formatRelativeTime(conn.lastPullAt, refNow())} · Runs while Orca is open`
              : 'Runs while Orca is open'
    const footer = el('p', 'og-footer', footerText)
    footer.setAttribute('data-footer-text', 'true')
    return footer
  }

  const renderBotSelector = (sections: BotSection[], focused: BotSection): HTMLElement => {
    const wrap = el('div', 'og-selector-wrap')
    const trigger = el('button', `og-bot-selector${dropdownOpen ? ' og-bot-selector-open' : ''}`)
    trigger.type = 'button'
    trigger.setAttribute('data-bot-trigger', 'true')
    trigger.setAttribute('data-focus-id', 'bot-trigger')
    trigger.setAttribute('aria-haspopup', 'listbox')
    trigger.setAttribute('aria-expanded', String(dropdownOpen))
    trigger.setAttribute('aria-controls', 'og-bot-listbox')
    const statusWord = getBotMetaStatus(focused)
    const counts = formatBotCounts(focused.routeCount, focused.threadCount).replace(/\u00a0/g, ' ')
    const baseAria = `Focused bot: ${focused.bot.name}, ${focused.bot.hostLabel}, ${statusWord}, ${counts.replace(' · ', ', ')}`
    trigger.setAttribute('data-aria-base', baseAria)
    trigger.setAttribute(
      'aria-label',
      `${baseAria}. ${dropdownOpen ? 'Close list' : 'Choose another bot'}`
    )

    const meta = el('span', 'og-bot-meta')
    meta.append(el('span', 'og-bot-name', focused.bot.name), renderBotSubMeta(focused))
    const chev = el('span', `og-chevron${dropdownOpen ? ' og-chevron-open' : ''}`)
    chev.setAttribute('aria-hidden', 'true')
    chev.appendChild(icon('chevron'))
    trigger.append(
      renderAvatar(focused.bot.avatar, focused.bot.id, focused.bot.name, 'lg', !focused.hasOfflineRoute && !focused.bot.paused),
      meta,
      chev
    )

    const listbox = el('div', 'og-dropdown-menu')
    listbox.id = 'og-bot-listbox'
    listbox.setAttribute('role', 'listbox')
    listbox.setAttribute('aria-label', 'Select Orca bot')
    if (!dropdownOpen) listbox.hidden = true

    const selectBot = (botId: string) => {
      if (botId !== focusedBotId) {
        focusedBotId = botId
        threadSearchOpen = false
        threadQuery = ''
        editingRouteId = null
        addPersonOpen = false
        addPersonRouteId = null
        lastMoved = null
      }
      dropdownOpen = false
      const picked = sections.find((s) => s.bot.id === botId)
      if (picked) announce(`Focused ${picked.bot.name}`)
      render()
      mainEl.querySelector<HTMLButtonElement>('[data-bot-trigger]')?.focus()
    }

    const optionButtons: HTMLButtonElement[] = []
    sections.forEach((sec) => {
      const selected = sec.bot.id === focused.bot.id
      const opt = el('button', `og-dropdown-option${selected ? ' og-dropdown-option-selected' : ''}`)
      opt.type = 'button'
      opt.setAttribute('role', 'option')
      opt.setAttribute('aria-selected', String(selected))
      opt.setAttribute('data-bot-option', sec.bot.id)
      opt.setAttribute('data-focus-id', `bot-option-${sec.bot.id}`)
      opt.tabIndex = -1
      const om = el('span', 'og-bot-meta')
      om.append(el('span', 'og-strong', sec.bot.name), renderBotSubMeta(sec))
      opt.append(
        renderAvatar(sec.bot.avatar, sec.bot.id, sec.bot.name, 'md', !sec.hasOfflineRoute && !sec.bot.paused),
        om
      )
      if (selected) {
        const chk = el('span', 'og-dropdown-check')
        chk.setAttribute('aria-hidden', 'true')
        chk.appendChild(icon('check'))
        opt.appendChild(chk)
      }
      opt.addEventListener('click', () => selectBot(sec.bot.id))
      optionButtons.push(opt)
      listbox.appendChild(opt)
    })

    const openAndFocus = (index?: number) => {
      setDropdownOpenInPlace(true)
      const activeIdx =
        index !== undefined
          ? Math.max(0, Math.min(optionButtons.length - 1, index))
          : Math.max(0, sections.findIndex((s) => s.bot.id === focused.bot.id))
      optionButtons[activeIdx]?.focus()
    }

    trigger.addEventListener('click', () => {
      if (dropdownOpen) {
        setDropdownOpenInPlace(false)
      } else {
        openAndFocus()
      }
    })

    trigger.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown') {
        ev.preventDefault()
        openAndFocus(Math.max(0, sections.findIndex((s) => s.bot.id === focused.bot.id)))
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault()
        openAndFocus(sections.length - 1)
      } else if (ev.key === 'Escape' && dropdownOpen) {
        ev.preventDefault()
        setDropdownOpenInPlace(false)
      }
    })

    listbox.addEventListener('keydown', (ev) => {
      const idx = optionButtons.indexOf(document.activeElement as HTMLButtonElement)
      if (ev.key === 'ArrowDown') {
        ev.preventDefault()
        optionButtons[(idx + 1) % optionButtons.length]?.focus()
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault()
        optionButtons[(idx - 1 + optionButtons.length) % optionButtons.length]?.focus()
      } else if (ev.key === 'Home') {
        ev.preventDefault()
        optionButtons[0]?.focus()
      } else if (ev.key === 'End') {
        ev.preventDefault()
        optionButtons[optionButtons.length - 1]?.focus()
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        setDropdownOpenInPlace(false)
        trigger.focus()
      }
    })

    wrap.addEventListener('focusout', (ev) => {
      if (!dropdownOpen) return
      const nextTarget = (ev as FocusEvent).relatedTarget as Node | null
      if (nextTarget && !wrap.contains(nextTarget)) {
        setDropdownOpenInPlace(false)
      }
    })

    wrap.append(trigger, listbox)
    return wrap
  }

  const renderUndoRow = (
    kind: 'route' | 'user',
    key: string,
    removingLabel: string,
    undoAriaLabel: string,
    onUndo: () => void,
    onCommitNow: () => void
  ): HTMLElement => {
    const fullKey = `${kind}:${key}`
    const ctrl = kind === 'route' ? routeUndos : userUndos
    const row = el('div', 'og-undo-row')
    row.setAttribute('data-undo-row', fullKey)
    row.addEventListener('pointerenter', () => {
      undoHoverPaused.add(fullKey)
      syncUndoPauseState(kind, key)
    })
    row.addEventListener('pointerleave', () => {
      undoHoverPaused.delete(fullKey)
      syncUndoPauseState(kind, key)
    })
    row.addEventListener('focusin', () => {
      undoFocusPaused.add(fullKey)
      syncUndoPauseState(kind, key)
    })
    row.addEventListener('focusout', (ev) => {
      const nextTarget = (ev as FocusEvent).relatedTarget as Node | null
      if (!nextTarget || !row.contains(nextTarget)) {
        undoFocusPaused.delete(fullKey)
        syncUndoPauseState(kind, key)
      }
    })
    const top = el('div', 'og-actions-between')
    const left = el('div', 'og-stack-sm')
    left.appendChild(el('span', 'og-body og-strike', removingLabel))
    const pausedSpan = el('span', 'og-muted', 'Paused')
    pausedSpan.setAttribute('data-undo-paused', fullKey)
    pausedSpan.hidden = !ctrl.isPaused(key)
    left.appendChild(pausedSpan)

    const actions = el('div', 'og-undo-actions')
    const removeNowBtn = el('button', 'og-btn og-btn-ghost og-btn-sm', 'Remove now')
    removeNowBtn.type = 'button'
    removeNowBtn.setAttribute('data-undo-now', fullKey)
    removeNowBtn.addEventListener('click', onCommitNow)

    const undoBtn = el('button', 'og-btn', 'Undo')
    undoBtn.type = 'button'
    undoBtn.setAttribute('aria-label', undoAriaLabel)
    undoBtn.setAttribute('data-undo-key', fullKey)
    undoBtn.setAttribute('data-focus-id', `undo:${fullKey}`)
    undoBtn.addEventListener('click', onUndo)
    actions.append(removeNowBtn, undoBtn)
    top.append(left, actions)
    const track = el('div', 'og-progress-track')
    track.setAttribute('aria-hidden', 'true')
    const bar = el('div', 'og-progress-bar')
    bar.setAttribute('data-undo-kind', kind)
    bar.setAttribute('data-undo-bar', key)
    bar.style.scale = `${ctrl.remainingFraction(key).toFixed(3)} 1`
    track.appendChild(bar)
    row.append(top, track)
    return row
  }

  const renderMovedBanner = (banner: LastMovedBanner): HTMLElement => {
    const box = el('div', 'og-card')
    const status = el('span', 'og-status-line')
    const chk = icon('check')
    chk.classList.add('og-check-ico')
    status.append(chk, el('span', '', `Moved ${banner.spaceLabel} to ${banner.toBotName}`))
    box.appendChild(status)
    if (banner.undoError) {
      box.appendChild(el('p', 'og-err-text', banner.undoError))
    }
    const actions = el('div', 'og-actions-end')

    const undoBtn = el('button', 'og-btn', 'Undo')
    undoBtn.type = 'button'
    undoBtn.setAttribute('data-focus-id', `moved-undo-${banner.routeId}`)
    undoBtn.setAttribute('aria-label', `Undo move ${banner.spaceLabel} to ${banner.toBotName}`)
    undoBtn.addEventListener('click', () => {
      const target = banner
      void request(
        `move:${target.routeId}`,
        () =>
          frameApi.plugin.request<ConnectorUiSnapshot>('ui.reassignRouteBot', {
            routeId: target.routeId,
            botId: target.fromBotId
          }),
        (next) => {
          applySnap(next)
          const movedBack = next.routes.find((r) => r.id === target.routeId)?.botId === target.fromBotId
          if (!movedBack || next.inlineFeedback?.tone === 'danger') {
            lastMoved = {
              ...target,
              undoError: next.inlineFeedback?.text || `Could not move ${target.spaceLabel} back.`
            }
            announce(lastMoved.undoError!)
            return
          }
          lastMoved = null
          announce(`Moved ${target.spaceLabel} back to ${target.fromBotName}`)
        },
        'chats'
      )
    })

    const jumpBtn = el('button', 'og-jump-link')
    jumpBtn.type = 'button'
    jumpBtn.setAttribute('data-focus-id', `moved-view-${banner.routeId}`)
    jumpBtn.append(el('span', '', `View ${banner.toBotName}`), rtlArrow())
    jumpBtn.addEventListener('click', () => {
      focusedBotId = banner.toBotId
      lastMoved = null
      threadSearchOpen = false
      threadQuery = ''
      render()
      mainEl.querySelector<HTMLButtonElement>('[data-bot-trigger]')?.focus()
    })

    actions.append(undoBtn, jumpBtn)
    box.appendChild(actions)
    return box
  }

  const renderConnectedWorkspace = (cur: ConnectorUiSnapshot): void => {
    const conn = cur.connection!
    const himmesLocked = isHimmesListenerLocked(cur)

    // Render workspace-level recovery banners (sign-in / auth failure, in-flight login, Console handoff, missing credential).
    const workspaceAuthFix = cur.health?.items.find(
      (i) =>
        i.status !== 'pass' &&
        (i.fixAction === 'signin' ||
          (i.id === 'auth' && (i.fixAction === 'replace-key' || i.fixAction === 'switch-keyless')))
    )
    if (workspaceAuthFix && workspaceAuthFix.fixAction) {
      const authCard = el('div', 'og-card')
      authCard.setAttribute('data-workspace-auth-fix', 'true')
      const aHead = el('div', 'og-section-head')
      aHead.append(
        el('h2', 'og-h3', workspaceAuthFix.label),
        el('span', `og-badge ${workspaceAuthFix.status === 'fail' ? 'og-badge-err' : 'og-badge-warn'}`, workspaceAuthFix.status === 'fail' ? 'Alert' : 'Warning')
      )
      authCard.append(aHead, el('p', 'og-muted', workspaceAuthFix.detail))
      const wsAuthErr = getSectionError('dialog')
      if (wsAuthErr) {
        const errNode = el('p', 'og-err-text', wsAuthErr)
        errNode.setAttribute('role', 'alert')
        authCard.appendChild(errNode)
      }
      const aAct = el('div', 'og-actions-end')
      const fixAction = workspaceAuthFix.fixAction
      const fixBusy = fixAction === 'signin' ? isSignInInFlight(cur) : isBusy(healthFixBusyKey(fixAction))
      const fixBtn = el('button', 'og-btn og-btn-primary')
      fixBtn.type = 'button'
      fixBtn.setAttribute('data-focus-id', 'workspace-auth-fix-btn')
      fixBtn.disabled = fixBusy
      fixBtn.append(
        el(
          'span',
          '',
          fixBusy
            ? healthFixBusyLabel(fixAction)
            : workspaceAuthFix.fixLabel ?? healthFixDefaultLabel(fixAction)
        )
      )
      if (fixAction === 'signin') fixBtn.appendChild(rtlIcon('external'))
      fixBtn.addEventListener('click', () => runHealthFix(workspaceAuthFix, 'root'))
      aAct.appendChild(fixBtn)
      authCard.appendChild(aAct)
      mainEl.appendChild(authCard)
    } else if (!settingsOpen) {
      const strayDlgErr = getSectionError('dialog')
      if (strayDlgErr) {
        const errNode = el('p', 'og-err-text', strayDlgErr)
        errNode.setAttribute('role', 'alert')
        mainEl.appendChild(errNode)
      }
    }

    const wsLoginBanner = renderLoginBanner(cur, 'dialog', 'root')
    if (wsLoginBanner) mainEl.appendChild(wsLoginBanner)

    const wsConsolePending = renderConsolePendingCard(cur, 'workspace')
    if (wsConsolePending) mainEl.appendChild(wsConsolePending)

    const wsCredRecovery = renderCredentialRecoveryCard(cur, 'workspace')
    if (wsCredRecovery) mainEl.appendChild(wsCredRecovery)

    const sections = buildBotSections(cur)
    focusedBotId = resolveFocusedBotId(sections, focusedBotId, cur.selectedBotId)
    const focused = sections.find((s) => s.bot.id === focusedBotId) ?? sections[0]
    if (!focused) {
      const empty = el('div', 'og-empty')
      empty.append(
        el('h2', 'og-h3', 'No bots found'),
        el('p', 'og-muted', 'Create an Orca bot, then refresh to pair it with Google Chat.')
      )
      const refreshBtn = el('button', 'og-btn og-btn-primary', isBusy('discovery') ? 'Refreshing…' : 'Refresh bots')
      refreshBtn.type = 'button'
      refreshBtn.disabled = isBusy('discovery')
      refreshBtn.addEventListener('click', () => {
        void request(
          'discovery',
          () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.refreshDiscovery'),
          (next) => {
            applySnap(next)
            announce('Refreshed Orca bots')
          }
        )
      })
      empty.appendChild(refreshBtn)
      mainEl.append(empty, renderRuntimeFooter(cur))
      return
    }

    const selectorWrap = el('div', 'og-stack-md')
    selectorWrap.appendChild(renderBotSelector(sections, focused))

    if (focused.hasOfflineRoute) {
      const offlineCard = el('div', 'og-card')
      const oHead = el('div', 'og-section-head')
      oHead.append(
        el('h2', 'og-h3', focused.bot.hostLabel),
        el('span', 'og-badge og-badge-warn', 'Host offline')
      )
      offlineCard.append(
        oHead,
        el('p', 'og-muted', `Messages for ${focused.bot.name} stay queued until the host reconnects.`)
      )
      const hostErr = getSectionError('host')
      if (hostErr) offlineCard.appendChild(el('p', 'og-err-text', hostErr))
      const oAct = el('div', 'og-actions-end')
      const retryBtn = el('button', 'og-btn', isBusy('retry-host') ? 'Retrying…' : 'Retry host')
      retryBtn.type = 'button'
      retryBtn.setAttribute('data-focus-id', `retry-host-${focused.bot.id}`)
      retryBtn.disabled = isBusy('retry-host')
      retryBtn.addEventListener('click', () => {
        runHealthFix(
          {
            id: 'orca',
            label: focused.bot.hostLabel,
            status: 'warn',
            detail: '',
            fixAction: 'retry-host',
            fixLabel: 'Retry host'
          },
          'root'
        )
      })
      oAct.appendChild(retryBtn)
      offlineCard.appendChild(oAct)
      selectorWrap.appendChild(offlineCard)
    }
    mainEl.appendChild(selectorWrap)

    const pairErr = getSectionError('pairing')
    if (pairErr) mainEl.appendChild(el('p', 'og-err-text', pairErr))

    if (focused.routeCount === 0 && (!lastMoved || lastMoved.fromBotId !== focused.bot.id)) {
      const empty = el('div', 'og-empty')
      empty.append(
        el('h2', 'og-h3', 'No chats paired yet'),
        el('p', 'og-muted', 'Send a one-time pairing code in a Google Chat DM or Space to link it here.')
      )
      const cta = el('button', 'og-btn og-btn-primary', `Pair chat with ${focused.bot.name}`)
      cta.type = 'button'
      cta.setAttribute('data-focus-id', `empty-pair-${focused.bot.id}`)
      cta.disabled = himmesLocked || isBusy('pair')
      cta.addEventListener('click', () => startPairing('dm', focused.bot.id))
      empty.appendChild(cta)
      if (himmesLocked) {
        empty.appendChild(el('p', 'og-muted', 'Resolve import in Connection settings first.'))
      }
      mainEl.append(empty, renderRuntimeFooter(cur))
      return
    }

    // PAIRED CHATS
    const chatSec = el('section', 'og-section')
    const chatHead = el('div', 'og-section-head')
    const chatTitle = el('div', 'og-section-title-row')
    chatTitle.append(el('h2', 'og-eyebrow', 'Paired chats'), el('span', 'og-muted', String(focused.routeCount)))
    const addChatBtn = el('button', 'og-icon-btn og-icon-btn-add')
    addChatBtn.type = 'button'
    addChatBtn.setAttribute('data-section-add', 'chats')
    addChatBtn.setAttribute('data-focus-id', 'add-chat-btn')
    addChatBtn.setAttribute(
      'aria-label',
      himmesLocked ? `Pair chat with ${focused.bot.name} (resolve import first)` : `Pair chat with ${focused.bot.name}`
    )
    addChatBtn.disabled = himmesLocked || isBusy('pair')
    addChatBtn.appendChild(icon('plus'))
    addChatBtn.addEventListener('click', () => startPairing('space', focused.bot.id, { errSection: 'chats' }))
    chatHead.append(chatTitle, addChatBtn)
    chatSec.appendChild(chatHead)

    const chatsErr = getSectionError('chats')
    if (chatsErr) chatSec.appendChild(el('p', 'og-err-text', chatsErr))

    if (lastMoved && lastMoved.fromBotId === focused.bot.id) {
      chatSec.appendChild(renderMovedBanner(lastMoved))
    }

    const labelCounts = new Map<string, number>()
    for (const r of focused.routes) {
      labelCounts.set(r.spaceLabel, (labelCounts.get(r.spaceLabel) ?? 0) + 1)
    }

    focused.routes.forEach((route, idx) => {
      if (routeUndos.has(route.id)) {
        chatSec.appendChild(
          renderUndoRow(
            'route',
            route.id,
            `Removing ${route.spaceLabel}`,
            `Undo remove ${route.spaceLabel}`,
            () => {
              undoHoverPaused.delete(`route:${route.id}`)
              undoFocusPaused.delete(`route:${route.id}`)
              routeUndos.undo(route.id)
              stopUndoTickIfIdle()
              announce(`Kept ${route.spaceLabel}`)
              render()
              mainEl.querySelector<HTMLElement>(`[data-row-focus="route:${route.id}"]`)?.focus()
            },
            () => {
              const payload = routeUndos.undo(route.id)
              if (payload) commitRouteRemoval(route.id, payload)
            }
          )
        )
        return
      }

      const isEditing = editingRouteId === route.id
      const isDuplicateLabel = (labelCounts.get(route.spaceLabel) ?? 0) > 1
      const row = el('div', `og-row${isEditing ? ' og-row-col og-row-lifted' : ''}`)
      const top = el('div', 'og-row-main')
      const copy = el('div', 'og-row-copy')
      copy.appendChild(el('span', 'og-strong', route.spaceLabel))
      if (!route.hostOnline) {
        copy.appendChild(el('span', 'og-badge og-badge-warn', 'Queued · reconnecting'))
      } else {
        const sub =
          route.mode === 'dm'
            ? route.allowedUsers.length === 1 && route.allowedUsers[0]?.isOwner
              ? 'Only you'
              : `${route.allowedUsers.length} people`
            : `Space · ${route.allowedUsers.length === 1 ? '1 person' : `${route.allowedUsers.length} people`}`
        copy.appendChild(el('span', 'og-muted', sub))
      }
      if (isDuplicateLabel) {
        copy.appendChild(el('span', 'og-mono-inline', route.spaceName))
      }

      const tools = el('div', 'og-tools')
      const moveBtn = el('button', 'og-btn og-btn-ghost og-btn-sm', 'Move')
      moveBtn.type = 'button'
      moveBtn.setAttribute('data-row-focus', `route:${route.id}`)
      moveBtn.setAttribute('data-focus-id', `route-move-${route.id}`)
      moveBtn.setAttribute('aria-label', `Move ${route.spaceLabel} to another bot`)
      moveBtn.addEventListener('click', () => {
        if (isEditing) {
          editingRouteId = null
          moveDraftBotByRoute.delete(route.id)
        } else {
          editingRouteId = route.id
          moveDraftBotByRoute.set(route.id, route.botId)
        }
        render()
        if (!isEditing) {
          mainEl.querySelector<HTMLSelectElement>(`#og-move-${route.id}`)?.focus()
        }
      })

      const delBtn = el('button', 'og-icon-btn')
      delBtn.type = 'button'
      delBtn.setAttribute('data-focus-id', `route-del-${route.id}`)
      delBtn.setAttribute('aria-label', `Remove ${route.spaceLabel}`)
      delBtn.appendChild(icon('trash'))
      delBtn.addEventListener('click', (ev) => {
        const viaKeyboard = ((ev as MouseEvent).detail ?? 0) === 0
        const globalIdx = cur.routes.findIndex((r) => r.id === route.id)
        routeUndos.schedule(route.id, {
          route,
          index: globalIdx >= 0 ? globalIdx : idx,
          botId: focused.bot.id,
          spaceLabel: route.spaceLabel
        })
        if (viaKeyboard) {
          undoFocusPaused.add(`route:${route.id}`)
          routeUndos.pause(route.id)
        }
        ensureUndoTick()
        announce(`Removing ${route.spaceLabel}. Undo available.`)
        render()
        if (viaKeyboard) {
          mainEl.querySelector<HTMLButtonElement>(`[data-undo-key="route:${route.id}"]`)?.focus()
        }
      })
      tools.append(moveBtn, delBtn)
      top.append(copy, tools)
      row.appendChild(top)

      if (route.mode === 'space' && !isDuplicateLabel) {
        const idFold = document.createElement('details')
        idFold.className = 'og-space-fold'
        const idSum = document.createElement('summary')
        idSum.setAttribute('data-focus-id', `route-id-sum-${route.id}`)
        const idChev = el('span', 'og-disclosure-chev')
        idChev.setAttribute('aria-hidden', 'true')
        idChev.appendChild(icon('chevron', true))
        idSum.append(el('span', '', 'Space ID'), idChev)
        const idVal = el('span', 'og-mono-inline', route.spaceName)
        idVal.setAttribute('dir', 'ltr')
        idFold.append(idSum, idVal)
        row.appendChild(idFold)
      }

      if (isEditing) {
        const draftBotId = moveDraftBotByRoute.get(route.id) ?? route.botId
        const lbl = el('label', 'og-field-label', `Assign ${route.spaceLabel} to bot`)
        lbl.htmlFor = `og-move-${route.id}`
        const inputRow = el('div', 'og-input-row')
        const { wrap: selWrap, select } = makeSelect(
          `og-move-${route.id}`,
          sections.map((s) => ({
            value: s.bot.id,
            label: `${s.bot.name} · ${s.bot.hostLabel}${s.synthesized ? ' (unavailable)' : s.hasOfflineRoute ? ' (offline)' : ''}`,
            disabled: s.synthesized && s.bot.id !== route.botId
          })),
          draftBotId
        )
        const confirmMoveBtn = el(
          'button',
          'og-btn og-btn-primary og-btn-sm',
          isBusy(`move:${route.id}`) ? 'Moving…' : 'Confirm move'
        )
        confirmMoveBtn.type = 'button'
        confirmMoveBtn.setAttribute('data-focus-id', `route-move-confirm-${route.id}`)
        const draftSec = sections.find((s) => s.bot.id === draftBotId)
        confirmMoveBtn.disabled =
          draftBotId === route.botId || Boolean(draftSec?.synthesized) || isBusy(`move:${route.id}`)

        select.addEventListener('change', () => {
          moveDraftBotByRoute.set(route.id, select.value)
          const nextSec = sections.find((s) => s.bot.id === select.value)
          confirmMoveBtn.disabled =
            select.value === route.botId || Boolean(nextSec?.synthesized) || isBusy(`move:${route.id}`)
        })
        select.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape') {
            ev.preventDefault()
            editingRouteId = null
            moveDraftBotByRoute.delete(route.id)
            render()
            mainEl.querySelector<HTMLButtonElement>(`[data-row-focus="route:${route.id}"]`)?.focus()
          }
        })
        confirmMoveBtn.addEventListener('click', () => {
          const nextBotId = moveDraftBotByRoute.get(route.id) ?? select.value
          const targetBot = sections.find((s) => s.bot.id === nextBotId)
          if (!targetBot || targetBot.synthesized || nextBotId === route.botId) return
          editingRouteId = null
          moveDraftBotByRoute.delete(route.id)
          void request(
            `move:${route.id}`,
            () =>
              frameApi.plugin.request<ConnectorUiSnapshot>('ui.reassignRouteBot', {
                routeId: route.id,
                botId: nextBotId
              }),
            (next) => {
              applySnap(next)
              const actualBotId = next.routes.find((r) => r.id === route.id)?.botId
              if (actualBotId !== nextBotId || next.inlineFeedback?.tone === 'danger') {
                setError('chats', next.inlineFeedback?.text || `Could not move ${route.spaceLabel}.`, focused.bot.id)
                announce(sectionError!.text)
                return
              }
              lastMoved = {
                routeId: route.id,
                spaceLabel: route.spaceLabel,
                fromBotId: focused.bot.id,
                fromBotName: focused.bot.name,
                toBotId: targetBot.bot.id,
                toBotName: targetBot.bot.name
              }
              announce(`Moved ${route.spaceLabel} to ${targetBot.bot.name}`)
            },
            'chats'
          )
        })

        const cancelMove = el('button', 'og-icon-btn')
        cancelMove.type = 'button'
        cancelMove.setAttribute('aria-label', `Cancel move for ${route.spaceLabel}`)
        cancelMove.appendChild(icon('close'))
        cancelMove.addEventListener('click', () => {
          editingRouteId = null
          moveDraftBotByRoute.delete(route.id)
          render()
          mainEl.querySelector<HTMLButtonElement>(`[data-row-focus="route:${route.id}"]`)?.focus()
        })
        inputRow.append(selWrap, confirmMoveBtn, cancelMove)
        row.append(lbl, inputRow)
        const hasThreadsForRoute = focused.threads.some((t) => t.routeLabel === route.spaceLabel)
        if (hasThreadsForRoute) {
          row.appendChild(
            el('p', 'og-muted', 'Starts fresh threads on the new bot. Undo restores routing only.')
          )
        }
      }

      chatSec.appendChild(row)
    })
    mainEl.appendChild(chatSec)

    // WHO CAN ASK (peer sibling rows — zero card-in-card nesting)
    const peopleSec = el('section', 'og-section')
    const peopleHead = el('div', 'og-section-head')
    const peopleTitle = el('div', 'og-section-title-row')
    const peopleCount = focused.allowedUsers.length
    peopleTitle.append(
      el('h2', 'og-eyebrow', 'Who can ask'),
      el('span', 'og-muted', String(peopleCount))
    )
    const addPersonBtn = el('button', 'og-icon-btn og-icon-btn-add')
    addPersonBtn.type = 'button'
    addPersonBtn.setAttribute('data-section-add', 'people')
    addPersonBtn.setAttribute('data-focus-id', 'add-person-btn')
    addPersonBtn.setAttribute(
      'aria-label',
      himmesLocked
        ? `Add allowed person to ${focused.bot.name} (resolve import first)`
        : `Add allowed person to ${focused.bot.name}`
    )
    addPersonBtn.disabled = himmesLocked || isBusy('pair')
    addPersonBtn.appendChild(icon('plus'))
    addPersonBtn.addEventListener('click', () => {
      addPersonOpen = !addPersonOpen
      if (addPersonOpen) {
        addPersonRouteId = focused.spaceRoutes[0]?.id ?? null
      }
      render()
      if (addPersonOpen) {
        mainEl.querySelector<HTMLElement>('[data-add-person-focus]')?.focus()
      }
    })
    peopleHead.append(peopleTitle, addPersonBtn)
    peopleSec.appendChild(peopleHead)

    const peopleErr = getSectionError('people')
    if (peopleErr) peopleSec.appendChild(el('p', 'og-err-text', peopleErr))

    if (peopleCount === 0) {
      peopleSec.appendChild(el('p', 'og-muted', 'No allowed people yet'))
    }

    focused.allowedUsers.forEach((entry: ScopedAllowedUser) => {
      if (userUndos.has(entry.key)) {
        const scope =
          focused.routes.length > 1 && entry.routeLabels.length > 0
            ? ` from ${entry.routeLabels.join(', ')}`
            : ''
        peopleSec.appendChild(
          renderUndoRow(
            'user',
            entry.key,
            `Removing ${entry.user.name}${scope}`,
            `Undo remove ${entry.user.name}`,
            () => {
              undoHoverPaused.delete(`user:${entry.key}`)
              undoFocusPaused.delete(`user:${entry.key}`)
              userUndos.undo(entry.key)
              stopUndoTickIfIdle()
              announce(`Kept ${entry.user.name}`)
              render()
              mainEl.querySelector<HTMLElement>(`[data-row-focus="user:${entry.key}"]`)?.focus()
            },
            () => {
              const payload = userUndos.undo(entry.key)
              if (payload) commitUserRemoval(entry.key, payload)
            }
          )
        )
        return
      }
      const row = el('div', 'og-row')
      const copy = el('div', 'og-row-copy')
      copy.append(
        el('span', 'og-strong', entry.user.isOwner ? `${entry.user.name} (you)` : entry.user.name),
        el('span', 'og-muted', entry.user.email)
      )
      if (focused.routes.length > 1 && entry.routeLabels.length > 0) {
        copy.appendChild(el('span', 'og-muted', entry.routeLabels.join(', ')))
      }
      row.appendChild(copy)
      if (entry.user.isOwner) {
        row.appendChild(el('span', 'og-badge og-badge-owner', 'Owner'))
      } else {
        const tools = el('div', 'og-tools og-tools-inline')
        const rmBtn = el('button', 'og-icon-btn')
        rmBtn.type = 'button'
        rmBtn.setAttribute('data-row-focus', `user:${entry.key}`)
        rmBtn.setAttribute('data-focus-id', `user-del-${entry.key}`)
        const scopeLabel = focused.routes.length > 1 ? ` (${entry.routeLabels.join(', ')})` : ''
        rmBtn.setAttribute('aria-label', `Remove ${entry.user.name} from ${focused.bot.name}${scopeLabel}`)
        rmBtn.appendChild(icon('trash'))
        rmBtn.addEventListener('click', (ev) => {
          const viaKeyboard = ((ev as MouseEvent).detail ?? 0) === 0
          userUndos.schedule(entry.key, {
            botId: focused.bot.id,
            user: entry.user,
            occurrences: entry.occurrences,
            routeLabels: entry.routeLabels
          })
          if (viaKeyboard) {
            undoFocusPaused.add(`user:${entry.key}`)
            userUndos.pause(entry.key)
          }
          ensureUndoTick()
          announce(`Removing ${entry.user.name}. Undo available.`)
          render()
          if (viaKeyboard) {
            mainEl.querySelector<HTMLButtonElement>(`[data-undo-key="user:${entry.key}"]`)?.focus()
          }
        })
        tools.appendChild(rmBtn)
        row.appendChild(tools)
      }
      peopleSec.appendChild(row)
    })

    if (addPersonOpen) {
      const addCard = el('div', 'og-card')
      addCard.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') {
          ev.preventDefault()
          addPersonOpen = false
          render()
          mainEl.querySelector<HTMLButtonElement>('[data-section-add="people"]')?.focus()
        }
      })
      if (focused.spaceRoutes.length === 0) {
        addCard.appendChild(el('p', 'og-muted', 'Pair a Space with this bot first to add allowed people.'))
        const btns = el('div', 'og-actions-end')
        const cancelBtn = el('button', 'og-btn og-btn-ghost', 'Cancel')
        cancelBtn.type = 'button'
        cancelBtn.addEventListener('click', () => {
          addPersonOpen = false
          render()
          mainEl.querySelector<HTMLButtonElement>('[data-section-add="people"]')?.focus()
        })
        const pairSpaceBtn = el('button', 'og-btn og-btn-primary', 'Pair a Space')
        pairSpaceBtn.type = 'button'
        pairSpaceBtn.setAttribute('data-add-person-focus', 'true')
        pairSpaceBtn.addEventListener('click', () =>
          startPairing('space', focused.bot.id, { intent: 'pair', errSection: 'people' })
        )
        btns.append(cancelBtn, pairSpaceBtn)
        addCard.appendChild(btns)
      } else {
        const selectedSpace =
          focused.spaceRoutes.find((r) => r.id === addPersonRouteId) ?? focused.spaceRoutes[0]
        addPersonRouteId = selectedSpace.id
        if (focused.spaceRoutes.length >= 2) {
          const spLbl = el('label', 'og-field-label', 'Target Space')
          spLbl.htmlFor = 'og-add-person-space'
          const { wrap: spWrap, select: spSel } = makeSelect(
            'og-add-person-space',
            focused.spaceRoutes.map((r) => ({ value: r.id, label: r.spaceLabel })),
            selectedSpace.id
          )
          spSel.setAttribute('data-add-person-focus', 'true')
          spSel.addEventListener('change', () => {
            addPersonRouteId = spSel.value
          })
          addCard.append(spLbl, spWrap)
        }
        addCard.appendChild(
          el(
            'p',
            'og-muted',
            `They send a code in ${selectedSpace.spaceLabel} to verify their Google identity. Existing access stays intact.`
          )
        )
        const btns = el('div', 'og-actions-end')
        const cancelBtn = el('button', 'og-btn og-btn-ghost', 'Cancel')
        cancelBtn.type = 'button'
        cancelBtn.addEventListener('click', () => {
          addPersonOpen = false
          render()
          mainEl.querySelector<HTMLButtonElement>('[data-section-add="people"]')?.focus()
        })
        const startBtn = el('button', 'og-btn og-btn-primary', 'Start pairing')
        startBtn.type = 'button'
        if (focused.spaceRoutes.length < 2) startBtn.setAttribute('data-add-person-focus', 'true')
        startBtn.addEventListener('click', () =>
          startPairing('space', focused.bot.id, {
            intent: 'add-person',
            targetRouteId: addPersonRouteId ?? selectedSpace.id,
            errSection: 'people'
          })
        )
        btns.append(cancelBtn, startBtn)
        addCard.appendChild(btns)
      }
      peopleSec.appendChild(addCard)
    }

    peopleSec.appendChild(el('p', 'og-muted', 'Requests run with your access. Approvals stay in Orca.'))
    if (focused.spaceRoutes.length > 0) {
      const spaceScope =
        focused.spaceRoutes.length === 1
          ? focused.spaceRoutes[0].spaceLabel
          : 'paired Spaces'
      peopleSec.appendChild(
        el(
          'p',
          'og-muted',
          `Anyone in ${spaceScope} can read replies. Only listed people can trigger ${focused.bot.name}.`
        )
      )
    }
    mainEl.appendChild(peopleSec)

    // ACTIVE THREADS (strictly scoped to focused bot; calm static read-only rows)
    const threadSec = el('section', 'og-section')
    const threadHead = el('div', 'og-section-head')
    const threadTitle = el('div', 'og-section-title-row')
    threadTitle.append(
      el('h2', 'og-eyebrow', 'Active threads'),
      el('span', 'og-muted', String(focused.threadCount))
    )
    threadHead.appendChild(threadTitle)
    if (focused.threadCount > 0 && !threadSearchOpen) {
      const searchBtn = el('button', 'og-icon-btn')
      searchBtn.type = 'button'
      searchBtn.setAttribute('data-thread-search-btn', 'true')
      searchBtn.setAttribute('data-focus-id', 'thread-search-btn')
      searchBtn.setAttribute('aria-label', `Search ${focused.bot.name} threads`)
      searchBtn.appendChild(icon('search'))
      searchBtn.addEventListener('click', () => {
        threadSearchOpen = true
        render()
        mainEl.querySelector<HTMLInputElement>('#og-thread-search')?.focus()
      })
      threadHead.appendChild(searchBtn)
    }
    threadSec.appendChild(threadHead)

    const threadListHost = el('div', 'og-stack-sm')
    const matchCountEl = el('span', 'og-muted')

    const paintThreadRows = () => {
      threadListHost.replaceChildren()
      if (focused.threadCount === 0) {
        threadListHost.appendChild(el('p', 'og-muted', 'No active threads yet'))
        return
      }
      const matches = filterBotThreads(focused.threads, threadQuery)
      matchCountEl.textContent = threadQuery.trim()
        ? `${matches.length} of ${focused.threadCount} · Read-only`
        : 'Read-only'

      if (matches.length === 0) {
        const emptySearch = el('div', 'og-empty-search')
        emptySearch.appendChild(el('span', 'og-muted', 'No matching threads'))
        const clearBtn = el('button', 'og-btn og-btn-ghost og-btn-sm', 'Clear search')
        clearBtn.type = 'button'
        clearBtn.addEventListener('click', () => {
          threadQuery = ''
          const inp = mainEl.querySelector<HTMLInputElement>('#og-thread-search')
          if (inp) {
            inp.value = ''
            inp.focus()
          }
          paintThreadRows()
          announce('Search cleared')
        })
        emptySearch.appendChild(clearBtn)
        threadListHost.appendChild(emptySearch)
        return
      }

      const clockNow = refNow()
      for (const t of matches) {
        const tr = el('div', 'og-thread-row')
        const tc = el('div', 'og-row-copy')
        tc.append(el('span', 'og-strong', t.title), el('span', 'og-muted', t.routeLabel))
        const timeEl = el('time', 'og-thread-time', formatRelativeTime(t.updatedAt, clockNow))
        timeEl.setAttribute('datetime', new Date(t.updatedAt).toISOString())
        tr.append(tc, timeEl)
        threadListHost.appendChild(tr)
      }
    }

    if (focused.threadCount > 0 && threadSearchOpen) {
      const searchWrap = el('div', 'og-stack-sm')
      const lbl = el('label', 'og-field-label', `Search ${focused.bot.name} threads`)
      lbl.htmlFor = 'og-thread-search'
      const inputRow = el('div', 'og-input-row')
      const input = document.createElement('input')
      input.id = 'og-thread-search'
      input.type = 'text'
      input.setAttribute('inputmode', 'search')
      input.setAttribute('role', 'searchbox')
      input.setAttribute('data-focus-id', 'og-thread-search')
      input.className = 'og-input'
      input.placeholder = 'Title or chat'
      input.value = threadQuery
      input.addEventListener('input', () => {
        threadQuery = input.value
        paintThreadRows()
        if (searchAnnounceTimer !== null) clearTimer(searchAnnounceTimer)
        searchAnnounceTimer = setTimer(() => {
          searchAnnounceTimer = null
          if (disposed) return
          const count = filterBotThreads(focused.threads, threadQuery).length
          announce(`${count} matching ${count === 1 ? 'thread' : 'threads'}`)
        }, SEARCH_ANNOUNCE_MS)
      })
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') {
          ev.preventDefault()
          threadQuery = ''
          threadSearchOpen = false
          render()
          mainEl.querySelector<HTMLButtonElement>('[data-thread-search-btn]')?.focus()
        }
      })
      const closeSearch = el('button', 'og-icon-btn')
      closeSearch.type = 'button'
      closeSearch.setAttribute('aria-label', 'Close thread search')
      closeSearch.appendChild(icon('close'))
      closeSearch.addEventListener('click', () => {
        threadQuery = ''
        threadSearchOpen = false
        render()
        mainEl.querySelector<HTMLButtonElement>('[data-thread-search-btn]')?.focus()
      })
      inputRow.append(input, closeSearch)
      searchWrap.append(lbl, inputRow, matchCountEl)
      threadSec.appendChild(searchWrap)
    }

    paintThreadRows()
    threadSec.appendChild(threadListHost)
    mainEl.appendChild(threadSec)

    // How to ask + calm runtime footer
    const footerWrap = el('div', 'og-footer-wrap')
    const howTo = document.createElement('details')
    howTo.className = 'og-how-to'
    const defaultOpen = !shouldCollapseHowToAsk(cur.totalTurnsCompleted)
    howTo.open = howToAskOpen !== null ? howToAskOpen : defaultOpen
    howTo.addEventListener('toggle', () => {
      howToAskOpen = howTo.open
    })
    const howSum = document.createElement('summary')
    howSum.setAttribute('data-focus-id', 'how-to-ask-summary')
    const howChev = el('span', 'og-disclosure-chev')
    howChev.setAttribute('aria-hidden', 'true')
    howChev.appendChild(icon('chevron'))
    howSum.append(el('span', '', 'How to ask'), howChev)
    const howBody = el('div', 'og-fold-body')
    howBody.appendChild(el('p', '', `DM ${conn.appDisplayName} or mention it in a paired Space. Send /new in DM to reset.`))
    howTo.append(howSum, howBody)
    footerWrap.append(howTo, renderRuntimeFooter(cur))
    mainEl.appendChild(footerWrap)
  }

  const renderCompletedStep = (summary: string, actionLabel?: string, onAction?: () => void): HTMLElement => {
    const row = el('div', 'og-row')
    const txt = el('span', 'og-muted', `✓ ${summary}`)
    row.appendChild(txt)
    if (actionLabel && onAction) {
      const btn = el('button', 'og-btn og-btn-ghost og-btn-sm', actionLabel)
      btn.type = 'button'
      btn.setAttribute('data-focus-id', `completed-step-${actionLabel.toLowerCase().replace(/\s+/g, '-')}`)
      btn.addEventListener('click', onAction)
      row.appendChild(btn)
    }
    return row
  }

  const renderSetupStep1 = (cur: ConnectorUiSnapshot): void => {
    const provBusy = isBusy('provision')
    const signInBusy = isSignInInFlight(cur)
    const discBusy = isBusy('discovery')
    const preflightBusy = isBusy('preflight')
    const cliMissing = cur.preflight.state === 'cli-missing'
    const needsSignIn =
      !cliMissing && (!cur.gcloudSignedInAccount || cur.preflight.state === 'signed-out')
    const effectiveManual =
      !cliMissing && !needsSignIn && (manualProjectMode || cur.projects.length === 0)
    const accounts = cur.gcloudAccounts ?? []
    const hasAccountChoices =
      accounts.length > 1 || accounts.some((a) => a !== cur.gcloudSignedInAccount)

    const triggerSignIn = (account?: string) => {
      if (isSignInInFlight(snap)) return
      accountChooserOpen = false
      void request(
        'signin',
        () =>
          frameApi.plugin.request<ConnectorUiSnapshot>(
            'ui.gcloudSignIn',
            account ? { account } : undefined,
            { timeoutMs: SIGNIN_TIMEOUT_MS }
          ),
        (next) => {
          if (next.projects.length > 0) {
            manualProjectMode = false
            showProjectPicker = false
          }
          applySnap(next)
          if (next.inlineFeedback?.tone === 'danger' || next.inlineFeedback?.tone === 'warning') {
            setError('setup', next.inlineFeedback.text)
            announce(next.inlineFeedback.text)
          } else if (next.gcloudSignedInAccount) {
            clearErrorFor('setup')
            announce(
              next.projects.length > 0
                ? `Signed in as ${next.gcloudSignedInAccount}. ${next.projects.length} projects loaded.`
                : `Signed in as ${next.gcloudSignedInAccount}`
            )
          }
        },
        'setup'
      )
    }

    const triggerSelectProject = (projectId: string) => {
      void request(
        'preflight',
        () =>
          frameApi.plugin.request<ConnectorUiSnapshot>(
            'ui.selectProject',
            { projectId },
            { timeoutMs: PROJECT_PREFLIGHT_TIMEOUT_MS }
          ),
        (next) => {
          applySnap(next)
          announce(`Checked project ${projectId}`)
        },
        'setup'
      )
    }

    const card = el('div', 'og-card og-stack-md')
    const head = el('div', 'og-section-head')
    head.appendChild(el('h2', 'og-h3', 'Choose default bot & project'))
    const refreshBtn = el('button', 'og-icon-btn')
    refreshBtn.type = 'button'
    refreshBtn.setAttribute('data-focus-id', 'setup-refresh-btn')
    refreshBtn.setAttribute('aria-label', 'Refresh bots and projects')
    refreshBtn.disabled = discBusy
    refreshBtn.appendChild(icon('refresh'))
    refreshBtn.addEventListener('click', () => {
      void request(
        'discovery',
        () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.refreshDiscovery'),
        (next) => {
          applySnap(next)
          announce('Refreshed bots and projects')
        },
        'setup'
      )
    })
    head.appendChild(refreshBtn)
    card.appendChild(head)

    // Semantic native radio picker with authentic Orca bot profile images (single dot cue)
    const fieldset = document.createElement('fieldset')
    fieldset.className = 'og-stack-sm'
    fieldset.appendChild(el('legend', 'og-field-label', 'Default bot'))
    if (cur.bots.length === 0) {
      fieldset.appendChild(el('p', 'og-muted', 'No bots found yet. Create an Orca bot, then refresh above.'))
    } else {
      const group = el('div', 'og-radio-group')
      for (const bot of cur.bots) {
        const selected = bot.id === cur.selectedBotId
        const label = el('label', `og-radio${selected ? ' og-radio-on' : ''}`)
        const input = document.createElement('input')
        input.type = 'radio'
        input.name = 'og-setup-bot'
        input.value = bot.id
        input.checked = selected
        input.className = 'og-radio-input'
        input.setAttribute('data-focus-id', `setup-bot-${bot.id}`)
        input.addEventListener('change', () => {
          if (!input.checked) return
          void request(
            null,
            () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.selectBot', { botId: bot.id }),
            (next) => {
              applySnap(next)
              announce(`Selected ${bot.name}`)
            },
            'setup'
          )
        })
        const dot = el('span', `og-radio-dot${selected ? ' og-radio-dot-on' : ''}`)
        dot.setAttribute('aria-hidden', 'true')
        const copy = el('div', 'og-row-copy')
        const botState = !bot.online ? 'Offline' : bot.paused ? 'Paused' : 'Online'
        copy.append(
          el('span', selected ? 'og-strong' : 'og-body', bot.name),
          el('span', 'og-muted', `${bot.hostLabel} · ${botState}`)
        )
        label.append(input, dot, renderAvatar(bot.avatar, bot.id, bot.name, 'sm'), copy)
        group.appendChild(label)
      }
      fieldset.appendChild(group)
    }
    card.appendChild(fieldset)

    // Google Cloud CLI missing / sign-in-first block
    if (cliMissing) {
      const cliBox = el('div', 'og-modal-callout')
      cliBox.appendChild(el('h3', 'og-h3', 'Google Cloud CLI required'))
      if (cur.preflight.cliErrorReason) {
        const reasonEl = el('p', 'og-err-text', cur.preflight.cliErrorReason)
        reasonEl.setAttribute('data-cli-error-reason', 'true')
        cliBox.appendChild(reasonEl)
      } else {
        const osPlatform = cur.platform ?? cur.lastProbe?.platform
        if (osPlatform === 'darwin') {
          cliBox.appendChild(
            el('p', 'og-muted', 'Install gcloud so Orca can sign in and list your Google Cloud projects.')
          )
          const cmdBlock = el('pre', 'og-mono-block', 'brew install --cask gcloud-cli')
          cmdBlock.setAttribute('dir', 'ltr')
          cliBox.appendChild(cmdBlock)
        } else if (osPlatform === 'linux') {
          cliBox.appendChild(
            el(
              'p',
              'og-muted',
              'Install the Google Cloud CLI Linux package (apt/dnf) or snap so Orca can sign in and list your Google Cloud projects.'
            )
          )
          const cmdBlock = el('pre', 'og-mono-block', 'sudo snap install google-cloud-cli --classic')
          cmdBlock.setAttribute('dir', 'ltr')
          cliBox.appendChild(cmdBlock)
        } else if (osPlatform === 'win32') {
          cliBox.appendChild(
            el(
              'p',
              'og-muted',
              'Download and run the Google Cloud CLI Windows installer (GoogleCloudSDKInstaller.exe), then check again.'
            )
          )
        } else {
          cliBox.appendChild(
            el(
              'p',
              'og-muted',
              'Install the Google Cloud CLI using the official install guide so Orca can sign in and list your projects.'
            )
          )
        }
      }
      const cliAct = el('div', 'og-actions-end')
      const installBtn = el('button', 'og-btn')
      installBtn.type = 'button'
      installBtn.setAttribute('data-focus-id', 'setup-install-gcloud')
      installBtn.append(el('span', '', 'Install guide'), rtlIcon('external'))
      installBtn.addEventListener('click', () => {
        void openExternalSafe('https://cloud.google.com/sdk/docs/install', 'setup')
      })
      const recheckBtn = el('button', 'og-btn og-btn-primary', discBusy ? 'Checking…' : 'Check again')
      recheckBtn.type = 'button'
      recheckBtn.setAttribute('data-focus-id', 'setup-recheck-gcloud')
      recheckBtn.disabled = discBusy
      recheckBtn.addEventListener('click', () => {
        void request(
          'discovery',
          () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.refreshDiscovery'),
          (next) => {
            applySnap(next)
            announce('Checked for Google Cloud CLI')
          },
          'setup'
        )
      })
      cliAct.append(installBtn, recheckBtn)
      cliBox.appendChild(cliAct)
      const extFallback = renderExternalFallback()
      if (extFallback) cliBox.appendChild(extFallback)
      card.appendChild(cliBox)
    } else if (needsSignIn) {
      const authBox = el('div', 'og-modal-callout')
      if (cur.gcloudSignedInAccount) {
        const authHead = el('div', 'og-section-head')
        authHead.append(
          el('span', 'og-field-label', 'Google account'),
          el('span', 'og-badge og-badge-warn', 'Expired')
        )
        authBox.append(
          authHead,
          el('span', 'og-kv-value', cur.gcloudSignedInAccount),
          el(
            'p',
            'og-muted',
            cur.preflight.summary || 'Google Cloud session expired. Sign in again to load your projects.'
          )
        )
      } else {
        authBox.append(
          el('h3', 'og-h3', 'Google Cloud sign-in'),
          el(
            'p',
            'og-muted',
            'Sign in with Google Cloud CLI so Orca can list your projects and configure the Chat app.'
          )
        )
      }
      if (accounts.length > 1) {
        const acctList = el('div', 'og-stack-sm')
        acctList.setAttribute('data-account-chooser', 'true')
        acctList.appendChild(el('span', 'og-field-label', 'Use an existing gcloud account'))
        for (const acct of accounts) {
          const acctBtn = el('button', 'og-btn og-account-btn')
          acctBtn.type = 'button'
          acctBtn.setAttribute('data-account-option', acct)
          acctBtn.setAttribute('data-focus-id', `setup-account-${acct}`)
          acctBtn.disabled = signInBusy
          acctBtn.appendChild(el('span', '', acct))
          if (acct === cur.gcloudSignedInAccount) {
            acctBtn.appendChild(el('span', 'og-badge', 'Current'))
          }
          acctBtn.addEventListener('click', () => triggerSignIn(acct))
          acctList.appendChild(acctBtn)
        }
        authBox.appendChild(acctList)
      }
      const authAct = el('div', 'og-actions-end')
      const signInBtn = el('button', 'og-btn og-btn-primary')
      signInBtn.type = 'button'
      signInBtn.setAttribute('data-focus-id', 'setup-signin-btn')
      signInBtn.disabled = signInBusy
      signInBtn.append(
        el(
          'span',
          '',
          signInBusy ? 'Signing in…' : cur.gcloudSignedInAccount ? 'Sign in again' : 'Sign in with Google'
        ),
        rtlIcon('external')
      )
      signInBtn.addEventListener('click', () => triggerSignIn())
      authAct.appendChild(signInBtn)
      authBox.appendChild(authAct)
      if (!cur.gcloudSignedInAccount) {
        authBox.appendChild(el('p', 'og-muted', 'Or run gcloud auth login in a terminal, then refresh.'))
      }
      card.appendChild(authBox)
    } else {
      const acctRow = el('div', 'og-kv')
      acctRow.appendChild(el('span', 'og-muted', 'Google account'))
      const acctEnd = el('div', 'og-actions-end')
      acctEnd.appendChild(el('span', 'og-kv-value', cur.gcloudSignedInAccount!))
      const switchBtn = el('button', 'og-btn og-btn-ghost og-btn-sm', signInBusy ? 'Signing in…' : 'Switch')
      switchBtn.type = 'button'
      switchBtn.setAttribute('aria-label', 'Switch Google account')
      switchBtn.setAttribute('data-focus-id', 'setup-switch-account')
      switchBtn.disabled = signInBusy
      switchBtn.addEventListener('click', () => {
        if (hasAccountChoices) {
          accountChooserOpen = !accountChooserOpen
          render()
          return
        }
        triggerSignIn()
      })
      acctEnd.appendChild(switchBtn)
      acctRow.appendChild(acctEnd)
      card.appendChild(acctRow)

      if (accountChooserOpen && accounts.length > 0) {
        const chooser = el('div', 'og-modal-callout')
        chooser.setAttribute('data-account-chooser', 'true')
        chooser.appendChild(el('span', 'og-field-label', 'Choose a Google account'))
        const list = el('div', 'og-stack-sm')
        for (const acct of accounts) {
          const acctBtn = el('button', 'og-btn og-account-btn')
          acctBtn.type = 'button'
          acctBtn.setAttribute('data-account-option', acct)
          acctBtn.setAttribute('data-focus-id', `setup-account-${acct}`)
          acctBtn.disabled = signInBusy
          acctBtn.appendChild(el('span', '', acct))
          if (acct === cur.gcloudSignedInAccount) {
            acctBtn.appendChild(el('span', 'og-badge', 'Current'))
          }
          acctBtn.addEventListener('click', () => triggerSignIn(acct))
          list.appendChild(acctBtn)
        }
        chooser.appendChild(list)
        const chooserAct = el('div', 'og-actions-end')
        const closeChooserBtn = el('button', 'og-btn og-btn-ghost og-btn-sm', 'Cancel')
        closeChooserBtn.type = 'button'
        closeChooserBtn.addEventListener('click', () => {
          accountChooserOpen = false
          render()
        })
        const newAcctBtn = el('button', 'og-btn og-btn-primary og-btn-sm')
        newAcctBtn.type = 'button'
        newAcctBtn.setAttribute('data-focus-id', 'setup-signin-new-account')
        newAcctBtn.disabled = signInBusy
        newAcctBtn.append(el('span', '', 'Sign in with new account'), rtlIcon('external'))
        newAcctBtn.addEventListener('click', () => triggerSignIn())
        chooserAct.append(closeChooserBtn, newAcctBtn)
        chooser.appendChild(chooserAct)
        card.appendChild(chooser)
      }

      // Project selector / manual entry (shown once signed in with a valid session)
      const projWrap = el('div', 'og-stack-sm')
      const projLbl = el('label', 'og-field-label', effectiveManual ? 'Project ID' : 'Google Cloud project')
      projLbl.htmlFor = effectiveManual ? 'og-manual-proj' : 'og-proj-select'
      projWrap.appendChild(projLbl)

      const selectHost = el('div', 'og-stack-sm')
      const manualErrEl = el('p', 'og-err-text')
      manualErrEl.id = 'og-manual-proj-err'
      manualErrEl.setAttribute('role', 'alert')
      const checkManualBtn = el('button', 'og-btn og-btn-sm', 'Check project')
      checkManualBtn.type = 'button'
      checkManualBtn.setAttribute('data-focus-id', 'setup-check-manual')

      const manualFormatMsg =
        'Use 6–30 lowercase letters, digits, or hyphens, starting with a letter and without a trailing hyphen.'

      const syncManualState = () => {
        const trimmed = manualProjectDraft.trim()
        const invalid =
          effectiveManual &&
          manualProjectTouched &&
          trimmed.length > 0 &&
          !PROJECT_ID_RE.test(trimmed)
        manualErrEl.textContent = invalid ? manualFormatMsg : ''
        manualErrEl.hidden = !invalid
        checkManualBtn.hidden = !(effectiveManual && trimmed.length > 0)
      }

      const paintProjectSelect = () => {
        selectHost.replaceChildren()
        const q = projectSearch.trim().toLowerCase()
        const filtered = q
          ? cur.projects.filter(
              (p) => p.id.toLowerCase().includes(q) || p.displayName.toLowerCase().includes(q)
            )
          : cur.projects
        const visible = filtered.slice(0, 100)
        const selectedInList = cur.selectedProjectId
          ? visible.some((p) => p.id === cur.selectedProjectId)
          : false
        const opts = visible.map((p) => ({
          value: p.id,
          label: `${p.id} · ${p.displayName}`
        }))
        if (cur.selectedProjectId && !selectedInList) {
          opts.unshift({
            value: cur.selectedProjectId,
            label: `${cur.selectedProjectId} (outside filter)`,
            disabled: false
          })
        }
        const { wrap: selWrap, select } = makeSelect(
          'og-proj-select',
          opts,
          cur.selectedProjectId ?? '',
          'Select a project'
        )
        select.addEventListener('change', () => {
          showProjectPicker = false
          manualProjectDraft = select.value
          triggerSelectProject(select.value)
        })
        selectHost.appendChild(selWrap)
        if (filtered.length > 100) {
          selectHost.appendChild(
            el('p', 'og-muted', `Showing 100 of ${filtered.length} matches — type to filter.`)
          )
        }
      }

      if (cur.projects.length > 5 && !effectiveManual) {
        const filterLbl = el('label', 'og-sr-only', 'Filter projects')
        filterLbl.htmlFor = 'og-proj-filter'
        const filterInput = document.createElement('input')
        filterInput.id = 'og-proj-filter'
        filterInput.type = 'text'
        filterInput.setAttribute('inputmode', 'search')
        filterInput.setAttribute('data-focus-id', 'og-proj-filter')
        filterInput.className = 'og-input'
        filterInput.placeholder = 'Search projects…'
        filterInput.value = projectSearch
        filterInput.addEventListener('input', () => {
          projectSearch = filterInput.value
          paintProjectSelect()
        })
        projWrap.append(filterLbl, filterInput)
      }

      const submitManualProject = () => {
        const trimmed = manualProjectDraft.trim()
        if (!trimmed) return
        manualProjectTouched = true
        if (!PROJECT_ID_RE.test(trimmed)) {
          syncManualState()
          announce(manualFormatMsg)
          return
        }
        triggerSelectProject(trimmed)
      }

      if (!effectiveManual) {
        paintProjectSelect()
        syncManualState()
        projWrap.appendChild(selectHost)
      } else {
        if (cur.projects.length === 0 && cur.preflight.state !== 'error' && !cur.projectsError) {
          projWrap.appendChild(
            el('p', 'og-muted', 'No projects returned for this account. Switch account, refresh, or enter a project ID.')
          )
        }
        const manualInput = document.createElement('input')
        manualInput.id = 'og-manual-proj'
        manualInput.type = 'text'
        manualInput.setAttribute('dir', 'ltr')
        manualInput.setAttribute('data-focus-id', 'og-manual-proj')
        manualInput.className = 'og-input'
        manualInput.placeholder = 'example-gchat-project'
        manualInput.value = manualProjectDraft
        const initInvalid =
          manualProjectTouched &&
          manualProjectDraft.trim().length > 0 &&
          !PROJECT_ID_RE.test(manualProjectDraft.trim())
        manualInput.classList.toggle('og-input-invalid', initInvalid)
        manualInput.setAttribute('aria-invalid', String(initInvalid))
        manualInput.setAttribute('aria-describedby', 'og-manual-proj-err')
        manualInput.addEventListener('input', () => {
          manualProjectDraft = manualInput.value
          manualProjectTouched = true
          const invalid =
            manualProjectDraft.trim().length > 0 && !PROJECT_ID_RE.test(manualProjectDraft.trim())
          manualInput.classList.toggle('og-input-invalid', invalid)
          manualInput.setAttribute('aria-invalid', String(invalid))
          syncManualState()
        })
        manualInput.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') submitManualProject()
        })
        syncManualState()
        projWrap.append(manualInput, manualErrEl)
      }

      if (cur.projectsTruncated) {
        const truncEl = el(
          'p',
          'og-muted',
          "Showing the first 200 projects — enter a Project ID manually if yours isn't listed."
        )
        truncEl.setAttribute('data-projects-truncated', 'true')
        projWrap.appendChild(truncEl)
      }
      if (cur.projectsError) {
        const projErrEl = el('p', 'og-err-text', cur.projectsError)
        projErrEl.setAttribute('role', 'alert')
        projErrEl.setAttribute('data-projects-error', 'true')
        projWrap.appendChild(projErrEl)
      }

      if (cur.projects.length > 0 || effectiveManual) {
        const modeRow = el('div', 'og-actions-between')
        if (cur.projects.length > 0) {
          const toggleManual = el(
            'button',
            'og-btn og-btn-ghost og-btn-sm',
            manualProjectMode ? 'Use project list' : 'Enter project ID manually'
          )
          toggleManual.type = 'button'
          toggleManual.setAttribute('data-focus-id', 'setup-toggle-manual')
          toggleManual.addEventListener('click', () => {
            manualProjectMode = !manualProjectMode
            if (!manualProjectMode && cur.selectedProjectId) manualProjectDraft = cur.selectedProjectId
            render()
          })
          modeRow.appendChild(toggleManual)
        }
        if (effectiveManual) {
          checkManualBtn.addEventListener('click', submitManualProject)
          modeRow.appendChild(checkManualBtn)
        }
        if (modeRow.children.length > 0) projWrap.appendChild(modeRow)
      }
      card.appendChild(projWrap)
    }

    const step1LoginBanner = renderLoginBanner(cur, 'setup', 'root')
    if (step1LoginBanner) card.appendChild(step1LoginBanner)

    const wsNote = el('p', 'og-muted', cur.preflight.workspaceNote || WORKSPACE_FALLBACK_NOTE)
    wsNote.setAttribute('data-workspace-note', 'true')
    card.appendChild(wsNote)

    // Preflight feedback (gated against stale project IDs)
    const draftMatchesChecked =
      !effectiveManual ||
      (manualProjectDraft.trim().length > 0 && manualProjectDraft.trim() === (cur.selectedProjectId ?? ''))
    const preflightMatches =
      draftMatchesChecked &&
      (!cur.preflight.projectId || cur.preflight.projectId === (cur.selectedProjectId ?? ''))
    const isCollision =
      !cliMissing && !needsSignIn && cur.preflight.state === 'collision' && preflightMatches && !showProjectPicker
    const recheckProjectId = cur.selectedProjectId ?? cur.preflight.projectId ?? manualProjectDraft.trim()

    if (!cliMissing && !needsSignIn) {
      if (cur.preflight.state === 'checking') {
        const row = el('div', 'og-row-main')
        row.append(el('span', 'og-spinner'), el('span', 'og-muted', 'Checking project…'))
        card.appendChild(row)
      } else if (!preflightMatches && cur.selectedProjectId) {
        card.appendChild(el('p', 'og-muted', 'Check the entered project ID to verify readiness.'))
      } else if (cur.preflight.state === 'ready' && preflightMatches) {
        const row = el('div', 'og-row-main')
        row.append(
          el('span', 'og-badge og-badge-ok', 'Ready'),
          el(
            'span',
            'og-muted',
            cur.preflight.keyPolicyBlocked
              ? 'Org policy blocks keys · using keyless sign-in'
              : cur.preflight.summary.replace(/^Ready\s*·\s*/i, '')
          )
        )
        card.appendChild(row)
        if (cur.preflight.saCreationBlocked || cur.preflight.detail) {
          card.appendChild(
            el(
              'p',
              cur.preflight.saCreationBlocked ? 'og-warn-text' : 'og-muted',
              cur.preflight.detail ?? 'Org policy may block creating a new service account.'
            )
          )
        }
      } else if (isCollision && cur.preflight.existingApp) {
        const colBox = el('div', 'og-modal-callout')
        const colHead = el('div', 'og-section-head')
        colHead.append(el('h3', 'og-h3', cur.preflight.summary), el('span', 'og-badge og-badge-warn', 'In use'))
        colBox.appendChild(colHead)
        if (cur.preflight.detail) colBox.appendChild(el('p', 'og-muted', cur.preflight.detail))
        const colAct = el('div', 'og-actions-end')
        const reuseBtn = el('button', 'og-btn', provBusy ? 'Connecting…' : 'Use existing app')
        reuseBtn.type = 'button'
        reuseBtn.setAttribute('data-focus-id', 'setup-reuse-app')
        reuseBtn.disabled = provBusy || !preflightMatches
        reuseBtn.addEventListener('click', () => {
          void request(
            'provision',
            () =>
              frameApi.plugin.request<ConnectorUiSnapshot>(
                'ui.startProvision',
                {
                  botId: cur.selectedBotId ?? cur.bots[0]?.id ?? '',
                  projectId: cur.selectedProjectId ?? '',
                  authMode: cur.preflight.authMode,
                  useExistingApp: true
                },
                { timeoutMs: PROVISION_START_TIMEOUT_MS }
              ),
            (next) => {
              applySnap(next)
              if (next.inlineFeedback?.tone === 'danger' || next.inlineFeedback?.tone === 'warning') {
                setError('setup', next.inlineFeedback.text)
                announce(next.inlineFeedback.text)
              } else {
                announce('Reusing existing Chat app')
              }
            },
            'setup'
          )
        })
        const altBtn = el('button', 'og-btn og-btn-primary', 'Pick another project')
        altBtn.type = 'button'
        altBtn.setAttribute('data-focus-id', 'setup-pick-alt')
        altBtn.addEventListener('click', () => {
          showProjectPicker = true
          render()
          const target =
            mainEl.querySelector<HTMLElement>('#og-proj-select') ??
            mainEl.querySelector<HTMLElement>('#og-manual-proj')
          target?.focus()
          announce('Select another Google Cloud project')
        })
        colAct.append(reuseBtn, altBtn)
        colBox.appendChild(colAct)
        card.appendChild(colBox)
      } else if (cur.preflight.state === 'missing-iam') {
        const box = el('div', 'og-modal-callout')
        box.appendChild(el('p', 'og-err-text', cur.preflight.summary))
        if (cur.preflight.missingPermissions?.length) {
          box.appendChild(el('pre', 'og-mono-block', cur.preflight.missingPermissions.join('\n')))
        }
        box.appendChild(
          el('p', 'og-muted', 'Ask a project admin to grant these permissions, or choose another project.')
        )
        if (recheckProjectId) {
          const act = el('div', 'og-actions-end')
          const recheckBtn = el('button', 'og-btn og-btn-sm', preflightBusy ? 'Checking…' : 'Check again')
          recheckBtn.type = 'button'
          recheckBtn.setAttribute('data-focus-id', 'setup-preflight-recheck')
          recheckBtn.disabled = preflightBusy
          recheckBtn.addEventListener('click', () => triggerSelectProject(recheckProjectId))
          act.appendChild(recheckBtn)
          box.appendChild(act)
        }
        card.appendChild(box)
      } else if (cur.preflight.state === 'error') {
        const errBox = el('div', 'og-modal-callout')
        errBox.appendChild(el('p', 'og-err-text', cur.preflight.detail ?? cur.preflight.summary))
        if (recheckProjectId) {
          const act = el('div', 'og-actions-end')
          const recheckBtn = el('button', 'og-btn og-btn-sm', preflightBusy ? 'Checking…' : 'Check again')
          recheckBtn.type = 'button'
          recheckBtn.setAttribute('data-focus-id', 'setup-preflight-recheck')
          recheckBtn.disabled = preflightBusy
          recheckBtn.addEventListener('click', () => triggerSelectProject(recheckProjectId))
          act.appendChild(recheckBtn)
          errBox.appendChild(act)
        }
        card.appendChild(errBox)
      }
    }

    const setupErr = getSectionError('setup')
    if (setupErr) card.appendChild(el('p', 'og-err-text', setupErr))
    const setupFb = renderFeedback(cur, setupErr)
    if (setupFb) card.appendChild(setupFb)

    if (!isCollision) {
      const canContinue =
        !cliMissing &&
        !needsSignIn &&
        Boolean(cur.selectedBotId) &&
        Boolean(cur.selectedProjectId) &&
        preflightMatches &&
        cur.preflight.state === 'ready' &&
        !provBusy
      const reason =
        cliMissing
          ? cur.preflight.cliErrorReason
            ? 'Fix Google Cloud CLI configuration first.'
            : 'Install Google Cloud CLI first.'
          : needsSignIn
            ? 'Sign in to Google Cloud first.'
            : !cur.selectedBotId || !cur.selectedProjectId
            ? 'Pick a bot and project first.'
            : !preflightMatches
              ? 'Check the entered project ID first.'
              : cur.preflight.state === 'collision'
                ? 'Pick another project or reuse the existing app.'
                : cur.preflight.state === 'checking'
                  ? 'Checking project…'
                  : cur.preflight.state === 'missing-iam'
                    ? 'Missing required permissions.'
                    : cur.preflight.state === 'error'
                      ? cur.preflight.summary
                      : null
      const ctaRow = el('div', 'og-actions-end')
      if (!canContinue && reason) ctaRow.appendChild(el('span', 'og-muted', reason))
      const cta = el('button', 'og-btn og-btn-primary', provBusy ? 'Setting up…' : 'Set up & continue')
      cta.type = 'button'
      cta.setAttribute('data-focus-id', 'setup-continue-btn')
      cta.disabled = !canContinue
      cta.addEventListener('click', () => {
        void request(
          'provision',
          () =>
            frameApi.plugin.request<ConnectorUiSnapshot>(
              'ui.startProvision',
              {
                botId: cur.selectedBotId!,
                projectId: cur.selectedProjectId!,
                authMode: cur.preflight.authMode,
                useExistingApp: false
              },
              { timeoutMs: PROVISION_START_TIMEOUT_MS }
            ),
          (next) => {
            applySnap(next)
            if (next.inlineFeedback?.tone === 'danger' || next.inlineFeedback?.tone === 'warning') {
              setError('setup', next.inlineFeedback.text)
              announce(next.inlineFeedback.text)
            } else {
              announce('Provisioning started')
            }
          },
          'setup'
        )
      })
      ctaRow.appendChild(cta)
      card.appendChild(ctaRow)
    }
    mainEl.appendChild(card)

    // Existing setup / himmes import disclosure (open state persisted across renders)
    const impFold = document.createElement('details')
    impFold.className = 'og-how-to'
    impFold.open = importFoldOpen
    impFold.addEventListener('toggle', () => {
      importFoldOpen = impFold.open
    })
    const impSum = document.createElement('summary')
    impSum.setAttribute('data-focus-id', 'setup-import-summary')
    const impChev = el('span', 'og-disclosure-chev')
    impChev.setAttribute('aria-hidden', 'true')
    impChev.appendChild(icon('chevron'))
    impSum.append(el('span', '', 'Use existing setup or admin profile'), impChev)
    const impBody = el('div', 'og-fold-body')
    const impLbl = el('label', 'og-field-label', 'Profile or himmes config path')
    impLbl.htmlFor = 'og-import-path'
    const impInput = document.createElement('input')
    impInput.id = 'og-import-path'
    impInput.type = 'text'
    impInput.setAttribute('dir', 'ltr')
    impInput.setAttribute('data-focus-id', 'og-import-path')
    impInput.className = 'og-input'
    impInput.placeholder = '~/.himmes/config.toml'
    impInput.value = importPath
    const impErrText = getSectionError('import')
    if (impErrText) {
      impInput.classList.add('og-input-invalid')
      impInput.setAttribute('aria-invalid', 'true')
      impInput.setAttribute('aria-describedby', 'og-import-err')
    }
    const impBtn = el('button', 'og-btn og-btn-primary', isBusy('import') ? 'Importing…' : 'Import')
    impBtn.type = 'button'
    impBtn.setAttribute('data-focus-id', 'setup-import-btn')
    impBtn.disabled = !importPath.trim() || isBusy('import')
    const submitImport = () => {
      const pathVal = importPath.trim()
      if (!pathVal || isBusy('import')) return
      importFoldOpen = true
      void request(
        'import',
        () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.importConfig', { filePath: pathVal }),
        (next) => {
          applySnap(next)
          importPath = ''
          importFoldOpen = false
          announce('Config imported')
        },
        'import'
      )
    }
    impInput.addEventListener('input', () => {
      importPath = impInput.value
      clearErrorFor('import')
      impBtn.disabled = !importPath.trim() || isBusy('import')
    })
    impInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') submitImport()
    })
    impBtn.addEventListener('click', submitImport)
    const impAct = el('div', 'og-actions-end')
    const guideBtn = el('button', 'og-btn')
    guideBtn.type = 'button'
    guideBtn.append(el('span', '', 'Console guide'), rtlIcon('external'))
    guideBtn.addEventListener('click', () =>
      void openExternalSafe('https://console.cloud.google.com/apis/api/chat.googleapis.com', 'import')
    )
    impAct.append(guideBtn, impBtn)
    impBody.append(impLbl, impInput)
    if (impErrText) {
      const errEl = el('p', 'og-err-text', impErrText)
      errEl.id = 'og-import-err'
      errEl.setAttribute('role', 'alert')
      impBody.appendChild(errEl)
    }
    const extFb = renderExternalFallback()
    if (extFb) impBody.appendChild(extFb)
    impBody.appendChild(impAct)
    impFold.append(impSum, impBody)
    mainEl.appendChild(impFold)
  }

  const renderSetupStep2 = (cur: ConnectorUiSnapshot): void => {
    const bot = cur.bots.find((b) => b.id === cur.selectedBotId)
    const job = cur.provisionJob
    const provBusy = isBusy('provision')

    mainEl.appendChild(
      renderCompletedStep(
        `${bot ? `${bot.name} · ${bot.hostLabel}` : 'Bot'} · ${cur.selectedProjectId ?? ''}`,
        'Back to setup',
        () => {
          void request(
            'provision',
            () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.cancelProvision'),
            (next) => {
              applySnap(next)
            },
            'setup'
          )
        }
      )
    )

    const card = el('div', 'og-card og-stack-md')
    const head = el('div', 'og-section-head')
    head.appendChild(el('h2', 'og-h3', 'Configuring Google Chat'))
    if (job) {
      const tone =
        job.status === 'done'
          ? 'og-badge-ok'
          : job.status === 'failed'
            ? 'og-badge-err'
            : job.status === 'needs-console'
              ? 'og-badge-warn'
              : 'og-badge-accent'
      const text =
        job.status === 'done'
          ? 'Ready'
          : job.status === 'failed'
            ? 'Failed'
            : job.status === 'needs-console'
              ? 'Action needed'
              : `${job.percent}%`
      head.appendChild(el('span', `og-badge ${tone}`, text))
    }
    card.appendChild(head)

    if (job) {
      const track = el('div', 'og-progress-track')
      track.setAttribute('role', 'progressbar')
      track.setAttribute('aria-label', 'Setup progress')
      track.setAttribute('aria-valuemin', '0')
      track.setAttribute('aria-valuemax', '100')
      track.setAttribute('aria-valuenow', String(job.percent))
      const bar = el('div', 'og-progress-bar')
      bar.style.scale = `${Math.max(0, Math.min(1, job.percent / 100))} 1`
      track.appendChild(bar)
      card.appendChild(track)

      const stages = el('div', 'og-stack-sm')
      job.stages.forEach((stage, i) => {
        const kv = el('div', 'og-kv')
        kv.appendChild(
          el('span', stage.status === 'pending' ? 'og-muted' : 'og-body', `${i + 1}/${job.stages.length} ${stage.label}`)
        )
        const cls =
          stage.status === 'done'
            ? 'og-badge og-badge-ok'
            : stage.status === 'running'
              ? 'og-badge og-badge-accent'
              : stage.status === 'failed'
                ? 'og-badge og-badge-err'
                : 'og-badge'
        const lbl =
          stage.status === 'done'
            ? 'Done'
            : stage.status === 'running'
              ? 'Running'
              : stage.status === 'failed'
                ? 'Failed'
                : 'Pending'
        kv.appendChild(el('span', cls, lbl))
        stages.appendChild(kv)
      })
      card.appendChild(stages)

      if (job.propagationHint) card.appendChild(el('p', 'og-muted', job.propagationHint))
      if (job.error) card.appendChild(el('p', 'og-err-text', job.error))

      if (job.status === 'needs-console' && job.consoleItems?.length) {
        const box = el('div', 'og-modal-callout')
        for (const ci of job.consoleItems) {
          box.append(el('span', 'og-field-label', ci.label), el('pre', 'og-mono-block', ci.value))
          if (ci.hint) box.appendChild(el('span', 'og-muted', ci.hint))
        }
        if (job.consoleUrl) {
          const act = el('div', 'og-actions-end')
          const openBtn = el('button', 'og-btn')
          openBtn.type = 'button'
          openBtn.append(el('span', '', 'Open Google Cloud Console'), rtlIcon('external'))
          openBtn.addEventListener('click', () => void openExternalSafe(job.consoleUrl!, 'setup'))
          act.appendChild(openBtn)
          box.appendChild(act)
        }
        const extFb = renderExternalFallback()
        if (extFb) box.appendChild(extFb)
        card.appendChild(box)
      }

      const step2LoginBanner = renderLoginBanner(cur, 'setup', 'root')
      if (step2LoginBanner) card.appendChild(step2LoginBanner)

      const setupErr = getSectionError('setup')
      if (setupErr) card.appendChild(el('p', 'og-err-text', setupErr))
      const fbNode = renderFeedback(cur, setupErr)
      if (fbNode) card.appendChild(fbNode)

      const actions = el('div', 'og-actions-end')
      const cancelBtn = el('button', 'og-btn og-btn-ghost', 'Cancel')
      cancelBtn.type = 'button'
      cancelBtn.disabled = provBusy
      cancelBtn.addEventListener('click', () => {
        void request(
          'provision',
          () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.cancelProvision'),
          (next) => {
            applySnap(next)
            announce('Setup cancelled')
          },
          'setup'
        )
      })
      actions.appendChild(cancelBtn)
      if (job.status === 'failed') {
        const sessionExpired = isSessionExpiredProvision(cur, job)
        const retryBtn = el(
          'button',
          sessionExpired ? 'og-btn' : 'og-btn og-btn-primary',
          provBusy ? 'Retrying…' : 'Retry step'
        )
        retryBtn.type = 'button'
        retryBtn.setAttribute('data-focus-id', 'prov-retry-btn')
        retryBtn.disabled = provBusy
        retryBtn.addEventListener('click', () => {
          void request(
            'provision',
            () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.retryProvision'),
            (next) => {
              applySnap(next)
              if (next.inlineFeedback?.tone === 'warning' || next.inlineFeedback?.tone === 'danger') {
                setError('setup', next.inlineFeedback.text)
                announce(next.inlineFeedback.text)
              } else {
                announce('Retrying provisioning')
              }
            },
            'setup'
          )
        })
        actions.appendChild(retryBtn)

        if (sessionExpired) {
          const signInBusy = isSignInInFlight(cur)
          const signInBtn = el('button', 'og-btn og-btn-primary')
          signInBtn.type = 'button'
          signInBtn.setAttribute('data-focus-id', 'prov-signin-btn')
          signInBtn.disabled = signInBusy
          signInBtn.append(
            el('span', '', signInBusy ? 'Signing in…' : 'Sign in again'),
            rtlIcon('external')
          )
          signInBtn.addEventListener('click', () => {
            if (isSignInInFlight(snap)) return
            void request(
              'signin',
              () =>
                frameApi.plugin.request<ConnectorUiSnapshot>('ui.gcloudSignIn', undefined, {
                  timeoutMs: SIGNIN_TIMEOUT_MS
                }),
              (next) => {
                applySnap(next)
                if (next.inlineFeedback?.tone === 'danger' || next.inlineFeedback?.tone === 'warning') {
                  setError('setup', next.inlineFeedback.text)
                  announce(next.inlineFeedback.text)
                } else if (next.gcloudSignedInAccount) {
                  clearErrorFor('setup')
                  announce(`Signed in as ${next.gcloudSignedInAccount}`)
                }
              },
              'setup'
            )
          })
          actions.appendChild(signInBtn)
        }
      } else if (job.status === 'needs-console' && cur.connection) {
        if (cur.connection.consolePending) {
          const verifyBtn = el(
            'button',
            'og-btn',
            isBusy('verify-console') ? 'Verifying…' : 'Verify setup'
          )
          verifyBtn.type = 'button'
          verifyBtn.setAttribute('data-focus-id', 'step2-verify-console')
          verifyBtn.disabled = isBusy('verify-console')
          verifyBtn.addEventListener('click', () => {
            void request(
              'verify-console',
              () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.verifyConsoleSetup'),
              (next) => {
                applySnap(next)
                if (next.inlineFeedback?.tone === 'warning' || next.inlineFeedback?.tone === 'danger') {
                  setError('setup', next.inlineFeedback.text)
                  announce(next.inlineFeedback.text)
                } else {
                  announce(
                    next.connection?.consolePending
                      ? 'Console setup still pending'
                      : 'Console setup verified'
                  )
                }
              },
              'setup'
            )
          })
          actions.appendChild(verifyBtn)
        }
        const contBtn = el('button', 'og-btn og-btn-primary', isBusy('pair') ? 'Starting…' : 'Continue to pairing')
        contBtn.type = 'button'
        contBtn.disabled = isBusy('pair')
        contBtn.addEventListener('click', () =>
          startPairing('dm', cur.selectedBotId ?? cur.bots[0]?.id, { errSection: 'setup' })
        )
        actions.appendChild(contBtn)
      }
      card.appendChild(actions)
    }

    mainEl.appendChild(card)
  }

  const renderSetupStep3 = (cur: ConnectorUiSnapshot): void => {
    const pairing = cur.pairing
    if (!pairing) return
    const bot = cur.bots.find((b) => b.id === pairing.targetBotId)
    const pairBusy = isBusy('pair')
    const confirmBusy = isBusy('confirm')
    const rejectBusy = isBusy('reject')
    const isSecondPlus = cur.routes.length > 0
    const isAddPerson = pairing.intent === 'add-person'
    const appName = cur.connection?.appDisplayName ?? '@Orca Helper'
    const pairKey = `${pairing.jobId}:${pairing.code}`
    const isCopied = copiedKey === pairKey
    const isCopyFailed = copyFailedKey === pairKey

    if (!isSecondPlus) {
      const doneWrap = el('div', 'og-stack-sm')
      doneWrap.appendChild(
        renderCompletedStep(
          `${bot ? `${bot.name} · ${bot.hostLabel}` : 'Bot'} · ${cur.selectedProjectId ?? ''}`,
          'Back to setup',
          () => {
            void request(
              'pair',
              () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.cancelPairing'),
              (next) => {
                applySnap(next)
              },
              'pairing'
            )
          }
        )
      )
      doneWrap.appendChild(
        renderCompletedStep(`${appName} configured`, 'Details', () => openConnectionDialog())
      )
      mainEl.appendChild(doneWrap)
    }

    const pairCredRecovery = renderCredentialRecoveryCard(cur, 'pairing')
    if (pairCredRecovery) mainEl.appendChild(pairCredRecovery)

    if (pairing.status === 'confirming' || pairing.status === 'sending-reply') {
      const card = el('div', 'og-card og-stack-sm')
      const head = el('div', 'og-section-head')
      head.append(
        el('h2', 'og-h3', isAddPerson ? 'Confirm person' : 'Confirm destination'),
        el('span', 'og-badge og-badge-accent', 'Matched')
      )
      card.appendChild(head)

      if (pairing.candidate) {
        const row = el('div', 'og-row-main')
        row.appendChild(renderAvatar(bot?.avatar, pairing.targetBotId, bot?.name ?? pairing.targetBotId, 'md'))
        const copy = el('div', 'og-row-copy')
        copy.appendChild(el('span', 'og-strong', `${pairing.candidate.spaceLabel} · ${pairing.candidate.senderName}`))
        const dest = el('span', 'og-muted')
        dest.append(
          document.createTextNode(`${pairing.candidate.senderEmail} `),
          rtlArrow(),
          document.createTextNode(` ${bot ? `${bot.name} · ${bot.hostLabel}` : pairing.targetBotId}`)
        )
        copy.appendChild(dest)
        row.appendChild(copy)
        card.appendChild(row)

        if (isAddPerson) {
          card.appendChild(
            el(
              'p',
              'og-muted',
              `Adds ${pairing.candidate.senderName} to ${pairing.targetSpaceLabel ?? pairing.candidate.spaceLabel} without changing existing access or threads.`
            )
          )
        } else {
          const existingRoute = cur.routes.find((r) => r.spaceName === pairing.candidate!.spaceName)
          if (existingRoute) {
            const warnBox = el('div', 'og-modal-callout')
            warnBox.appendChild(
              el(
                'p',
                'og-warn-text',
                `Replaces ${existingRoute.spaceLabel} on ${existingRoute.botName}, its allowed people, and active thread links.`
              )
            )
            card.appendChild(warnBox)
          }
        }
      }

      if (pairing.error) card.appendChild(el('p', 'og-err-text', pairing.error))
      const pairErr = getSectionError('pairing')
      if (pairErr && pairErr !== pairing.error) card.appendChild(el('p', 'og-err-text', pairErr))

      card.appendChild(el('p', 'og-muted', 'Requests run with your access. Approvals stay in Orca.'))
      const act = el('div', 'og-actions-end')
      const rejectBtn = el('button', 'og-btn og-btn-ghost', rejectBusy ? 'Rejecting…' : 'Reject')
      rejectBtn.type = 'button'
      rejectBtn.setAttribute('data-focus-id', 'pair-reject-btn')
      rejectBtn.setAttribute('aria-label', 'Reject pairing')
      rejectBtn.disabled = rejectBusy || confirmBusy || pairing.status === 'sending-reply'
      rejectBtn.addEventListener('click', () => {
        void request(
          'reject',
          () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.confirmPairing', { approve: false }),
          (next) => {
            applySnap(next)
            announcedExpiredKey = null
            announce('Pairing rejected. New code ready.')
          },
          'pairing'
        )
      })
      const confirmBtn = el(
        'button',
        'og-btn og-btn-primary',
        pairing.status === 'sending-reply' || confirmBusy ? 'Sending…' : 'Confirm & test'
      )
      confirmBtn.type = 'button'
      confirmBtn.setAttribute('data-focus-id', 'pair-confirm-btn')
      confirmBtn.setAttribute('aria-label', 'Confirm & test destination reply')
      confirmBtn.disabled = confirmBusy || rejectBusy || pairing.status === 'sending-reply'
      confirmBtn.addEventListener('click', () => {
        void request(
          'confirm',
          () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.confirmPairing', { approve: true }),
          (next) => {
            applySnap(next)
            if (next.inlineFeedback?.tone === 'danger' || next.inlineFeedback?.tone === 'warning') {
              setError('pairing', next.inlineFeedback.text)
              announce(next.inlineFeedback.text)
              return
            }
            if (!next.pairing) {
              focusedBotId = pairing.targetBotId
              announce(next.inlineFeedback?.text || 'Test reply verified · Connected')
            } else {
              announce('Pairing still awaiting confirmation')
            }
          },
          'pairing'
        )
      })
      act.append(rejectBtn, confirmBtn)
      card.appendChild(act)
      mainEl.appendChild(card)
      return
    }

    const card = el('div', 'og-card og-stack-md')
    const head = el('div', 'og-section-head')
    head.appendChild(
      el(
        'h2',
        'og-h3',
        isAddPerson
          ? `Add person to ${pairing.targetSpaceLabel ?? 'Space'}`
          : isSecondPlus
            ? 'Add conversation'
            : 'Pair & verify'
      )
    )
    const cancelBtn = el('button', 'og-icon-btn')
    cancelBtn.type = 'button'
    cancelBtn.setAttribute('data-focus-id', 'pair-cancel-btn')
    cancelBtn.setAttribute('aria-label', 'Cancel pairing')
    cancelBtn.disabled = pairBusy
    cancelBtn.appendChild(icon('close'))
    cancelBtn.addEventListener('click', () => {
      void request(
        'pair',
        () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.cancelPairing'),
        (next) => {
          applySnap(next)
          announce('Pairing cancelled')
        },
        'pairing'
      )
    })
    head.appendChild(cancelBtn)
    card.appendChild(head)

    if (isSecondPlus && bot) {
      const targetRow = el('div', 'og-row-main')
      targetRow.appendChild(renderAvatar(bot.avatar, bot.id, bot.name, 'sm'))
      targetRow.appendChild(
        el('span', 'og-muted', `${bot.name} · ${bot.hostLabel}${pairing.targetSpaceLabel ? ` · ${pairing.targetSpaceLabel}` : ''}`)
      )
      card.appendChild(targetRow)
    }

    // Mode radios (hidden during add-person, which is strictly Space verification)
    if (!isAddPerson) {
      const modeFs = document.createElement('fieldset')
      modeFs.appendChild(el('legend', 'og-sr-only', 'Conversation type'))
      const modeRow = el('div', 'og-radio-group og-radio-group-row')
      for (const m of [
        { value: 'dm' as const, label: 'Direct message' },
        { value: 'space' as const, label: 'Space' }
      ]) {
        const selected = pairing.mode === m.value
        const label = el('label', `og-radio${selected ? ' og-radio-on' : ''}`)
        const input = document.createElement('input')
        input.type = 'radio'
        input.name = 'og-pair-mode'
        input.value = m.value
        input.checked = selected
        input.className = 'og-radio-input'
        input.setAttribute('data-focus-id', `pair-mode-${m.value}`)
        input.addEventListener('change', () => {
          if (!input.checked) return
          startPairing(m.value, pairing.targetBotId)
        })
        const dot = el('span', `og-radio-dot${selected ? ' og-radio-dot-on' : ''}`)
        dot.setAttribute('aria-hidden', 'true')
        label.append(input, dot, el('span', 'og-body', m.label))
        modeRow.appendChild(label)
      }
      modeFs.appendChild(modeRow)
      card.appendChild(modeFs)
    }

    const clockNow = refNow()
    const remainingMs = pairing.expiresAt - clockNow
    const isExpired = pairing.status === 'expired' || (pairing.status === 'listening' && remainingMs <= 0)
    const isFailed = pairing.status === 'failed'

    if (isFailed) {
      const failErr = el('p', 'og-err-text', pairing.error || 'Pairing failed. Request a new code.')
      failErr.setAttribute('role', 'alert')
      failErr.setAttribute('data-pairing-error', 'true')
      card.appendChild(failErr)
    } else if (!isExpired) {
      // Integrated pairing code box with in-place icon-only Copy button (Q7, AGY-01, CODEX-20)
      const codeBlock = el('div', 'og-stack-sm')
      const codeTop = el('div', 'og-actions-between')
      const codeLbl = el('span', 'og-field-label', 'Pairing code')
      codeLbl.id = 'og-pair-code-lbl'
      const copiedBadge = el('span', 'og-status-line')
      copiedBadge.setAttribute('data-copied-pill', pairKey)
      copiedBadge.hidden = !isCopied
      const chk = icon('check')
      chk.classList.add('og-check-ico')
      copiedBadge.append(chk, el('span', '', 'Copied'))
      codeTop.append(codeLbl, copiedBadge)
      codeBlock.appendChild(codeTop)

      const codeRow = el('div', 'og-code-row')
      const codeBox = el('div', 'og-code-box')
      codeBox.setAttribute('role', 'group')
      codeBox.setAttribute('aria-labelledby', 'og-pair-code-lbl')
      const codeText = el('span', '', pairing.code)
      codeText.setAttribute('dir', 'ltr')
      codeBox.appendChild(codeText)
      const copyBtn = el('button', 'og-icon-btn')
      copyBtn.type = 'button'
      copyBtn.setAttribute('data-focus-id', 'pair-copy-btn')
      copyBtn.setAttribute('aria-label', 'Copy pairing code')
      copyBtn.replaceChildren(icon(isCopied ? 'check' : 'copy'))
      copyBtn.addEventListener('click', () => {
        const expectedKey = pairKey
        void copyText(pairing.code).then((ok) => {
          if (disposed || !snap?.pairing) return
          const activeKey = `${snap.pairing.jobId}:${snap.pairing.code}`
          if (activeKey !== expectedKey) return
          if (!ok) {
            copyFailedKey = expectedKey
            copiedKey = null
            const failNote = mainEl.querySelector<HTMLElement>('[data-copy-fail-hint]')
            if (failNote) failNote.hidden = false
            announce('Copy failed — select the pairing code and press Ctrl+C or Cmd+C')
            return
          }
          copyFailedKey = null
          copiedKey = expectedKey
          announce('Copied pairing code')
          // Update feedback in place without rebuilding the DOM (preserves keyboard focus).
          const pill = mainEl.querySelector<HTMLElement>(`[data-copied-pill="${escapeAttrValue(expectedKey)}"]`)
          if (pill) pill.hidden = false
          copyBtn.replaceChildren(icon('check'))
          if (copyTimer !== null) clearTimer(copyTimer)
          copyTimer = setTimer(() => {
            copyTimer = null
            if (copiedKey !== expectedKey) return
            copiedKey = null
            if (disposed) return
            const p = mainEl.querySelector<HTMLElement>(`[data-copied-pill="${escapeAttrValue(expectedKey)}"]`)
            if (p) p.hidden = true
            const b = mainEl.querySelector<HTMLButtonElement>('[data-focus-id="pair-copy-btn"]')
            if (b) b.replaceChildren(icon('copy'))
          }, COPY_FEEDBACK_MS)
        })
      })
      codeBox.appendChild(copyBtn)

      const openChatBtn = el('button', 'og-btn')
      openChatBtn.type = 'button'
      openChatBtn.append(el('span', '', 'Open Chat'), rtlIcon('external'))
      openChatBtn.addEventListener('click', () => void openExternalSafe('https://chat.google.com', 'pairing'))
      codeRow.append(codeBox, openChatBtn)
      codeBlock.appendChild(codeRow)

      const copyFailHint = el('p', 'og-warn-text', 'Could not copy automatically. Select the code above to copy.')
      copyFailHint.setAttribute('data-copy-fail-hint', 'true')
      copyFailHint.hidden = !isCopyFailed
      codeBlock.appendChild(copyFailHint)

      const extFb = renderExternalFallback()
      if (extFb) codeBlock.appendChild(extFb)

      codeBlock.appendChild(
        el(
          'p',
          'og-muted',
          pairing.mode === 'dm'
            ? `Send ${pairing.code} to ${appName} in Google Chat.`
            : `Mention ${appName} with ${pairing.code} in ${pairing.targetSpaceLabel ?? 'the Space'}.`
        )
      )
      card.appendChild(codeBlock)
    }

    const listenRow = el('div', 'og-actions-between')
    const left = el('div', 'og-row-main')
    if (!isExpired && !isFailed) {
      left.appendChild(el('span', 'og-spinner'))
    }
    const cd = el(
      'span',
      isExpired ? 'og-warn-text' : 'og-muted',
      isFailed
        ? 'Request a new code'
        : isExpired
          ? 'Code expired'
          : `Listening · ${formatCountdown(pairing.expiresAt, clockNow)} left`
    )
    cd.setAttribute('data-pairing-countdown', 'true')
    left.appendChild(cd)

    const newCodeBtn = el('button', `og-btn ${isExpired || isFailed ? 'og-btn-primary' : 'og-btn-ghost og-btn-sm'}`, pairBusy ? 'Requesting…' : 'New code')
    newCodeBtn.type = 'button'
    newCodeBtn.setAttribute('data-focus-id', 'pair-new-code')
    newCodeBtn.disabled = pairBusy
    newCodeBtn.addEventListener('click', () =>
      startPairing(pairing.mode, pairing.targetBotId, {
        intent: pairing.intent,
        targetRouteId: pairing.targetRouteId,
        errSection: 'pairing'
      })
    )
    listenRow.append(left, newCodeBtn)
    card.appendChild(listenRow)

    const pairErr = getSectionError('pairing')
    if (pairErr && pairErr !== pairing.error) card.appendChild(el('p', 'og-err-text', pairErr))
    if (pairing.error && !isFailed) {
      const pErrEl = el('p', 'og-err-text', pairing.error)
      pErrEl.setAttribute('role', 'alert')
      pErrEl.setAttribute('data-pairing-error', 'true')
      card.appendChild(pErrEl)
    }

    if (pairing.showTroubleshoot) {
      const tb = document.createElement('details')
      tb.className = 'og-how-to'
      tb.open = troubleshootOpen
      tb.addEventListener('toggle', () => {
        troubleshootOpen = tb.open
      })
      const sum = document.createElement('summary')
      sum.setAttribute('data-focus-id', 'pair-troubleshoot-summary')
      const chev = el('span', 'og-disclosure-chev')
      chev.setAttribute('aria-hidden', 'true')
      chev.appendChild(icon('chevron'))
      sum.append(el('span', '', 'Not seeing app?'), chev)
      const body = el('div', 'og-fold-body')
      body.append(
        el(
          'p',
          '',
          `In Google Chat, open New chat, search ${appName}, and confirm you are signed in with ${cur.gcloudSignedInAccount ?? 'your tester account'}.`
        ),
        el('p', '', 'For a Space, pick the app from @ autocomplete and confirm Add to space.')
      )
      tb.append(sum, body)
      card.appendChild(tb)
    }

    mainEl.appendChild(card)
  }

  const render = (): void => {
    if (disposed) return
    const focusSnap = captureFocus(mainEl)
    mainEl.replaceChildren()
    ensureCountdownTimer()

    if (!snap) {
      const head = el('div', 'og-header')
      head.appendChild(el('h1', 'og-h2', 'Google Chat'))
      mainEl.appendChild(head)
      if (loadError) {
        mainEl.appendChild(el('p', 'og-err-text', loadError))
        const retryBtn = el('button', 'og-btn og-btn-primary', 'Retry')
        retryBtn.type = 'button'
        retryBtn.addEventListener('click', () => {
          void request('init', () => frameApi.plugin.request<ConnectorUiSnapshot>('ui.snapshot'), (initial) => {
            applySnap(initial)
            manualProjectDraft = initial.selectedProjectId ?? ''
          })
        })
        mainEl.appendChild(retryBtn)
      } else {
        mainEl.appendChild(el('p', 'og-muted', 'Loading Google Chat connector…'))
      }
      return
    }

    const cur = snap
    const hasActiveProvision = Boolean(
      cur.provisionJob &&
        (cur.provisionJob.status === 'running' ||
          cur.provisionJob.status === 'failed' ||
          cur.provisionJob.status === 'needs-console')
    )
    const isConnectedSurface =
      Boolean(cur.connection) &&
      cur.status !== 'unconfigured' &&
      cur.status !== 'pairing' &&
      !hasActiveProvision

    rootEl.classList.toggle('og-root-tight', !isConnectedSurface)
    mainEl.classList.toggle('og-main-tight', !isConnectedSurface)

    mainEl.appendChild(renderTopHeader(cur, isConnectedSurface))
    if (loadError) mainEl.appendChild(el('p', 'og-err-text', loadError))

    if (hasActiveProvision) {
      renderSetupStep2(cur)
    } else if (isConnectedSurface) {
      renderConnectedWorkspace(cur)
    } else if (cur.status === 'pairing' || cur.setupStep === 3) {
      renderSetupStep3(cur)
    } else if (cur.setupStep === 2) {
      renderSetupStep2(cur)
    } else {
      renderSetupStep1(cur)
    }

    reconcileDetachedUndoRows()
    restoreFocus(mainEl, focusSnap)
    if (settingsOpen) {
      renderDialog()
    }
  }

  const subs: FrameDisposable[] = []
  subs.push(
    frameApi.plugin.on('ui.updated', (next) => {
      if (disposed) return
      const incoming = next as ConnectorUiSnapshot
      const nextJson = JSON.stringify(incoming)
      if (nextJson === lastSnapJson) return
      // Avoid rebuilding focused DOM when only lastPullAt telemetry ticked.
      if (snap?.connection && incoming.connection) {
        const prevNoPull = JSON.stringify({
          ...snap,
          connection: { ...snap.connection, lastPullAt: null }
        })
        const nextNoPull = JSON.stringify({
          ...incoming,
          connection: { ...incoming.connection, lastPullAt: null }
        })
        if (prevNoPull === nextNoPull) {
          applySnap(incoming)
          const footer = mainEl.querySelector('[data-footer-text]')
          if (footer) footer.textContent = renderRuntimeFooter(incoming).textContent
          return
        }
      }
      applySnap(incoming)
      if (incoming.health) checkStatusText = null
      render()
    })
  )
  subs.push(
    frameApi.plugin.on('probe.updated', (probeSnap) => {
      if (disposed || !snap) return
      const payload = probeSnap as { lastProbe?: RuntimeProbeResult | null }
      if (payload?.lastProbe) {
        applySnap({ ...snap, lastProbe: payload.lastProbe })
        render()
      }
    })
  )
  if (frameApi.on) {
    subs.push(
      frameApi.on('theme', (theme) => {
        const t = theme as { colorScheme?: string }
        applyThemeClass(t?.colorScheme)
      })
    )
  }

  render()
  void frameApi.plugin
    .request<ConnectorUiSnapshot>('ui.snapshot')
    .then((initial) => {
      if (disposed) return
      applySnap(initial)
      manualProjectDraft = initial.selectedProjectId ?? ''
      render()
      if (options.initialOpenDialog && initial.connection) {
        openConnectionDialog()
      }
    })
    .catch((err) => {
      if (disposed) return
      loadError = err instanceof Error ? err.message : String(err)
      render()
    })

  const dispose = (): void => {
    disposed = true
    routeUndos.clearAll()
    userUndos.clearAll()
    undoHoverPaused.clear()
    undoFocusPaused.clear()
    for (const timer of [copyTimer, searchAnnounceTimer, closeAnimTimer, undoTickTimer, countdownTimer]) {
      if (timer !== null) clearTimer(timer)
    }
    copyTimer = null
    searchAnnounceTimer = null
    closeAnimTimer = null
    undoTickTimer = null
    countdownTimer = null
    document.removeEventListener('pointerdown', onDocPointerDown)
    dialog.removeEventListener('cancel', onDialogCancel)
    dialog.removeEventListener('close', onDialogClose)
    dialog.removeEventListener('pointerdown', onDialogPointerDown)
    dialog.removeEventListener('pointerup', onDialogPointerUp)
    for (const s of subs) {
      try {
        s.dispose()
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  return {
    dispose,
    getSnapshot: () => snap,
    getFocusedBotId: () => focusedBotId,
    openConnectionDialog,
    closeConnectionDialog
  }
}

// Auto-mount inside Orca's isolated HTML panel frame (disabled when tests or preview harness set data-og-manual-mount).
if (
  typeof document !== 'undefined' &&
  typeof globalThis !== 'undefined' &&
  'orca' in globalThis &&
  !document.body?.dataset?.ogManualMount
) {
  const api = (globalThis as unknown as { orca: OrcaFrameApiLike }).orca
  const handle = mountPanel(document.body, api)
  window.addEventListener?.('beforeunload', () => handle.dispose(), { once: true })
}
