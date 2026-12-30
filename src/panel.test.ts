// Lightweight zero-dependency DOM & interaction tests for the `ui: "html"` Google Chat panel.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mountPanel, type OrcaFrameApiLike } from './panel'
import type { ConnectorUiSnapshot, UiScenarioName } from './protocol'
import { getScenarioSnapshot, SCENARIOS } from './scenarios'
import * as workerMain from './worker'

type Listener = (ev: FakeEvent) => void

class FakeEvent {
  type: string
  key = ''
  clientX = 0
  clientY = 0
  detail = 0
  target: FakeNode | null = null
  relatedTarget: FakeNode | null = null
  defaultPrevented = false
  constructor(
    type: string,
    init?: { key?: string; clientX?: number; clientY?: number; detail?: number; relatedTarget?: FakeNode | null }
  ) {
    this.type = type
    if (init?.key !== undefined) this.key = init.key
    if (init?.clientX !== undefined) this.clientX = init.clientX
    if (init?.clientY !== undefined) this.clientY = init.clientY
    if (init?.detail !== undefined) this.detail = init.detail
    if (init?.relatedTarget !== undefined) this.relatedTarget = init.relatedTarget
  }
  preventDefault(): void {
    this.defaultPrevented = true
  }
}

class FakeClassList {
  private set = new Set<string>()
  private sync: () => void
  constructor(sync: () => void) {
    this.sync = sync
  }
  load(value: string): void {
    this.set = new Set(value.split(/\s+/).filter(Boolean))
  }
  toString(): string {
    return [...this.set].join(' ')
  }
  add(...names: string[]): void {
    for (const n of names) if (n) this.set.add(n)
    this.sync()
  }
  remove(...names: string[]): void {
    for (const n of names) this.set.delete(n)
    this.sync()
  }
  contains(name: string): boolean {
    return this.set.has(name)
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force === undefined ? !this.set.has(name) : force
    if (next) this.set.add(name)
    else this.set.delete(name)
    this.sync()
    return next
  }
}

class FakeNode {
  tagName = '#text'
  parentNode: FakeElement | null = null
  private _text = ''
  get textContent(): string {
    return this._text
  }
  set textContent(v: string) {
    this._text = String(v ?? '')
  }
  contains(other: FakeNode | null): boolean {
    return other === this
  }
  remove(): void {
    if (!this.parentNode) return
    const idx = this.parentNode.children.indexOf(this)
    if (idx >= 0) this.parentNode.children.splice(idx, 1)
    this.parentNode = null
  }
}

class FakeElement extends FakeNode {
  readonly children: FakeNode[] = []
  readonly attributes = new Map<string, string>()
  readonly style: Record<string, string> = {}
  readonly dataset: Record<string, string> = {}
  readonly classList: FakeClassList
  private listeners = new Map<string, Listener[]>()
  private doc: FakeDocument
  id = ''
  type = ''
  name = ''
  value = ''
  src = ''
  alt = ''
  decoding = ''
  placeholder = ''
  htmlFor = ''
  disabled = false
  checked = false
  selected = false
  hidden = false
  open = false
  tabIndex = 0
  rect = { left: 10, top: 10, right: 350, bottom: 500 }

  constructor(tagName: string, doc: FakeDocument) {
    super()
    this.tagName = tagName.toUpperCase()
    this.doc = doc
    this.classList = new FakeClassList(() => {
      const str = this.classList.toString()
      if (str) this.attributes.set('class', str)
      else this.attributes.delete('class')
    })
  }

  get className(): string {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.load(val)
    if (val) this.attributes.set('class', val)
    else this.attributes.delete('class')
  }

  get textContent(): string {
    return this.children.map((c) => c.textContent).join('')
  }
  set textContent(v: string) {
    this.children.length = 0
    if (v) {
      const t = new FakeNode()
      t.parentNode = this
      t.textContent = String(v)
      this.children.push(t)
    }
  }

  setAttribute(k: string, v: string): void {
    const str = String(v)
    this.attributes.set(k, str)
    if (k === 'id') this.id = str
    else if (k === 'class') this.classList.load(str)
    else if (k === 'hidden') this.hidden = true
    else if (k === 'open') this.open = true
    else if (k === 'type') this.type = str
    else if (k === 'name') this.name = str
    else if (k === 'value') this.value = str
    else if (k === 'src') this.src = str
    else if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
      this.dataset[camel] = str
    }
  }
  getAttribute(k: string): string | null {
    if (k === 'id' && this.id) return this.id
    if (k === 'value' && this.value) return this.value
    if (k === 'type' && this.type) return this.type
    if (k === 'for' && this.htmlFor) return this.htmlFor
    return this.attributes.get(k) ?? null
  }
  hasAttribute(k: string): boolean {
    if (k === 'open') return this.open || this.attributes.has('open')
    if (k === 'hidden') return this.hidden || this.attributes.has('hidden')
    return this.attributes.has(k)
  }
  removeAttribute(k: string): void {
    this.attributes.delete(k)
    if (k === 'open') this.open = false
    if (k === 'hidden') this.hidden = false
  }

  appendChild<T extends FakeNode>(node: T): T {
    if (node.parentNode) node.remove()
    node.parentNode = this
    this.children.push(node)
    if (this.tagName === 'SELECT' && node instanceof FakeElement && node.selected && !this.value) {
      this.value = node.value
    }
    return node
  }
  append(...nodes: (FakeNode | string)[]): void {
    for (const n of nodes) {
      if (typeof n === 'string') {
        const t = new FakeNode()
        t.textContent = n
        this.appendChild(t)
      } else {
        this.appendChild(n)
      }
    }
  }
  replaceChildren(...nodes: (FakeNode | string)[]): void {
    for (const c of this.children) c.parentNode = null
    this.children.length = 0
    this.append(...nodes)
  }
  contains(other: FakeNode | null): boolean {
    if (other === this) return true
    for (const c of this.children) if (c.contains(other)) return true
    return false
  }
  getBoundingClientRect() {
    return this.rect
  }
  showModal(): void {
    this.open = true
    this.attributes.set('open', '')
  }
  close(): void {
    this.open = false
    this.attributes.delete('open')
    this.dispatchEvent(new FakeEvent('close'))
  }
  focus(): void {
    this.doc.activeElement = this
  }
  select(): void {}

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type)
    if (!list) return
    const idx = list.indexOf(fn)
    if (idx >= 0) list.splice(idx, 1)
  }
  dispatchEvent(ev: FakeEvent): boolean {
    if (!ev.target) ev.target = this
    const list = this.listeners.get(ev.type) ?? []
    for (const fn of [...list]) fn(ev)
    if (ev.type === 'keydown' || ev.type === 'focusin' || ev.type === 'focusout' || ev.type === 'pointerdown' || ev.type === 'pointerup') {
      if (this.parentNode) this.parentNode.dispatchEvent(ev)
    }
    return !ev.defaultPrevented
  }
  click(): void {
    if (this.disabled) return
    this.dispatchEvent(new FakeEvent('click'))
  }

  private matchesSimple(sel: string): boolean {
    const parts = sel.match(/([.#]?[A-Za-z0-9_-]+|\[[^\]]+\])/g)
    if (!parts) return false
    for (const p of parts) {
      if (p.startsWith('#')) {
        if (this.id !== p.slice(1)) return false
      } else if (p.startsWith('.')) {
        if (!this.classList.contains(p.slice(1))) return false
      } else if (p.startsWith('[')) {
        const inner = p.slice(1, -1)
        const eq = inner.indexOf('=')
        if (eq === -1) {
          if (!this.hasAttribute(inner)) return false
        } else {
          const k = inner.slice(0, eq)
          const v = inner.slice(eq + 1).replace(/^["']|["']$/g, '')
          if (this.getAttribute(k) !== v) return false
        }
      } else if (this.tagName !== p.toUpperCase()) {
        return false
      }
    }
    return true
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = []
    const groups = selector.split(',').map((s) => s.trim()).filter(Boolean)
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (!(child instanceof FakeElement)) continue
        for (const group of groups) {
          const chain = group.match(/(?:[^\s\[]|\[[^\]]*\])+/g) ?? []
          if (chain.length === 1 && child.matchesSimple(chain[0])) {
            results.push(child)
            break
          }
          if (chain.length > 1 && child.matchesSimple(chain[chain.length - 1])) {
            let cur: FakeElement | null = child.parentNode
            let idx = chain.length - 2
            while (cur && idx >= 0) {
              if (cur.matchesSimple(chain[idx])) idx--
              cur = cur.parentNode
            }
            if (idx < 0) {
              results.push(child)
              break
            }
          }
        }
        walk(child)
      }
    }
    walk(this)
    return results
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

class FakeDocument {
  documentElement: FakeElement
  head: FakeElement
  body: FakeElement
  activeElement: FakeElement
  private listeners = new Map<string, Listener[]>()
  constructor() {
    this.documentElement = new FakeElement('html', this)
    this.head = new FakeElement('head', this)
    this.body = new FakeElement('body', this)
    this.body.dataset.ogManualMount = 'true'
    this.documentElement.append(this.head, this.body)
    this.activeElement = this.body
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this)
  }
  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this)
  }
  createTextNode(text: string): FakeNode {
    const n = new FakeNode()
    n.textContent = text
    return n
  }
  querySelector(sel: string): FakeElement | null {
    return this.documentElement.querySelector(sel)
  }
  querySelectorAll(sel: string): FakeElement[] {
    return this.documentElement.querySelectorAll(sel)
  }
  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type)
    if (!list) return
    const idx = list.indexOf(fn)
    if (idx >= 0) list.splice(idx, 1)
  }
  dispatchEvent(ev: FakeEvent): void {
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev)
  }
}

function setupFakeDom(opts: { supportClosedBy?: boolean } = {}) {
  const supportClosedBy = opts.supportClosedBy ?? true
  const doc = new FakeDocument()
  const prevDoc = (globalThis as Record<string, unknown>).document
  const prevCss = (globalThis as Record<string, unknown>).CSS
  const prevDlg = (globalThis as Record<string, unknown>).HTMLDialogElement
  ;(globalThis as Record<string, unknown>).document = doc
  ;(globalThis as Record<string, unknown>).CSS = {
    supports: () => true,
    escape: (s: string) => s
  }
  ;(globalThis as Record<string, unknown>).HTMLDialogElement = supportClosedBy
    ? class {
        closedBy = 'any'
      }
    : class {}
  const restore = () => {
    ;(globalThis as Record<string, unknown>).document = prevDoc
    ;(globalThis as Record<string, unknown>).CSS = prevCss
    ;(globalThis as Record<string, unknown>).HTMLDialogElement = prevDlg
  }
  return { doc, restore }
}

const flush = async (ticks = 5) => {
  for (let i = 0; i < ticks; i++) await Promise.resolve()
}

function makeTimerHarness() {
  let clock = 1_798_448_000_000
  let nextId = 1
  const timers = new Map<number, { fn: () => void; at: number }>()
  return {
    now: () => clock,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++
      timers.set(id, { fn, at: clock + ms })
      return id
    },
    clearTimer: (h: unknown) => {
      timers.delete(h as number)
    },
    advance: async (ms: number) => {
      clock += ms
      for (const [id, t] of [...timers.entries()]) {
        if (t.at <= clock) {
          timers.delete(id)
          t.fn()
        }
      }
      await flush(8)
    }
  }
}

function makeMockFrameApi(
  initialSnap: ConnectorUiSnapshot,
  handlers: Record<string, (input: unknown, options?: { timeoutMs?: number }) => unknown> = {}
) {
  let current = initialSnap
  const calls: Array<{ name: string; input: unknown; options?: { timeoutMs?: number } }> = []
  const pluginListeners = new Map<string, Array<(payload: unknown) => void>>()
  const frameListeners = new Map<string, Array<(payload: unknown) => void>>()
  const openedUrls: string[] = []
  const savedFiles: Array<{ suggestedName?: string; mimeType?: string; data: string }> = []

  const api: OrcaFrameApiLike = {
    plugin: {
      request: async <T>(name: string, input?: unknown, options?: { timeoutMs?: number }): Promise<T> => {
        calls.push({ name, input, options })
        if (name === 'ui.snapshot') return current as T
        if (handlers[name]) {
          const out = await handlers[name](input, options)
          if (name.startsWith('ui.') && name !== 'ui.exportProfile' && out && typeof out === 'object' && 'status' in out) {
            current = out as ConnectorUiSnapshot
          }
          return out as T
        }
        return current as T
      },
      on: (event, fn) => {
        const list = pluginListeners.get(event) ?? []
        list.push(fn)
        pluginListeners.set(event, list)
        return { dispose: () => {} }
      }
    },
    on: (event, fn) => {
      const list = frameListeners.get(event) ?? []
      list.push(fn)
      frameListeners.set(event, list)
      return { dispose: () => {} }
    },
    shell: {
      openExternal: async (url) => {
        openedUrls.push(url)
        return { opened: true }
      }
    },
    files: {
      saveAs: async (opts) => {
        savedFiles.push(opts)
        return { status: 'saved' }
      }
    }
  }

  return {
    api,
    calls,
    openedUrls,
    savedFiles,
    emitFrame: (event: string, payload: unknown) => {
      for (const fn of frameListeners.get(event) ?? []) fn(payload)
    },
    emitPlugin: (event: string, payload: unknown) => {
      for (const fn of pluginListeners.get(event) ?? []) fn(payload)
    }
  }
}

test('panel renders all 11 scenarios cleanly with zero tabs and correct gear alert badges', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    for (const name of Object.keys(SCENARIOS) as UiScenarioName[]) {
      const snap = getScenarioSnapshot(name)
      const { api } = makeMockFrameApi(snap)
      const handle = mountPanel(doc.body as unknown as HTMLElement, api)
      try {
        await flush()

        assert.equal(doc.querySelectorAll('[role="tab"]').length, 0, `${name}: unexpected role="tab"`)
        assert.equal(doc.querySelectorAll('[role="tablist"]').length, 0, `${name}: unexpected tablist`)
        const dialog = doc.querySelector('dialog')!
        assert.equal(dialog.getAttribute('closedby'), 'any')
        assert.equal(dialog.getAttribute('role'), null)
        assert.equal(dialog.getAttribute('aria-modal'), null)

        const gear = doc.querySelector('[data-gear-trigger]')
        if (gear) {
          assert.equal(gear.getAttribute('aria-haspopup'), 'dialog')
          assert.equal(gear.getAttribute('aria-expanded'), null)
          if (name === 'connected') {
            assert.equal(doc.querySelector('.og-gear-badge'), null)
          } else if (name === 'connected-remote-offline') {
            assert.ok(doc.querySelector('.og-gear-badge-warn'))
          } else if (name === 'connected-check-error') {
            assert.ok(doc.querySelector('.og-gear-badge-err'))
          } else if (name === 'import-himmes-paused') {
            assert.ok(doc.querySelector('.og-gear-badge-warn'))
            assert.ok(doc.body.textContent.includes('Listener locked until import is resolved.'))
          }
        }
      } finally {
        handle.dispose()
      }
    }
  } finally {
    restore()
  }
})

test('panel Bot Selector dropdown switches bots, isolates content, renders authentic vs fallback avatars, and supports keyboard nav', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    const snap = getScenarioSnapshot('connected')
    const { api } = makeMockFrameApi(snap)
    const handle = mountPanel(doc.body as unknown as HTMLElement, api)
    try {
      await flush()

      // Default focused bot is Helper Bot with synthetic <img> avatar and only its own thread/users.
      assert.equal(handle.getFocusedBotId(), 'bot-helper')
      assert.ok(doc.querySelector('.og-bot-selector img.og-avatar-img'))
      assert.ok(doc.body.textContent.includes('Draft release note summary'))
      assert.equal(doc.body.textContent.includes('RDS replica lag check'), false)
      assert.equal(doc.body.textContent.includes('Sam Patel'), false)

      // Keyboard open with ArrowDown opens on currently focused bot (index 0: Helper Bot).
      const trigger = doc.querySelector('[data-bot-trigger]')!
      trigger.dispatchEvent(new FakeEvent('keydown', { key: 'ArrowDown' }))
      let opts = doc.querySelectorAll('[data-bot-option]')
      assert.equal(opts.length, 3)
      assert.equal(doc.activeElement, opts[0])
      opts[0].dispatchEvent(new FakeEvent('keydown', { key: 'End' }))
      assert.equal(doc.activeElement, opts[2])
      opts[2].dispatchEvent(new FakeEvent('keydown', { key: 'Home' }))
      assert.equal(doc.activeElement, opts[0])
      opts[0].dispatchEvent(new FakeEvent('keydown', { key: 'ArrowUp' }))
      assert.equal(doc.activeElement, opts[2])
      opts[2].dispatchEvent(new FakeEvent('keydown', { key: 'Escape' }))
      assert.equal(doc.querySelector('#og-bot-listbox')?.hidden, true)
      assert.equal(doc.activeElement, doc.querySelector('[data-bot-trigger]'))

      doc.querySelector('[data-bot-trigger]')!.click()
      assert.equal(doc.querySelector('#og-bot-listbox')?.hidden, false)
      const outsideEv = new FakeEvent('pointerdown')
      outsideEv.target = doc.body
      doc.dispatchEvent(outsideEv)
      assert.equal(doc.querySelector('#og-bot-listbox')?.hidden, true)

      // Focus leaving dropdown closes listbox (AGY-06 / CODEX-27).
      doc.querySelector('[data-bot-trigger]')!.click()
      assert.equal(doc.querySelector('#og-bot-listbox')?.hidden, false)
      doc.querySelector('.og-selector-wrap')!.dispatchEvent(new FakeEvent('focusout', { relatedTarget: doc.body }))
      assert.equal(doc.querySelector('#og-bot-listbox')?.hidden, true)

      doc.querySelector('[data-bot-trigger]')!.dispatchEvent(new FakeEvent('keydown', { key: 'ArrowDown' }))
      opts = doc.querySelectorAll('[data-bot-option]')
      opts[0].dispatchEvent(new FakeEvent('keydown', { key: 'ArrowDown' }))
      assert.equal(doc.activeElement, opts[1])
      opts[1].click()

      assert.equal(handle.getFocusedBotId(), 'bot-ops')
      assert.equal(doc.querySelector('.og-bot-selector img.og-avatar-img'), null)
      assert.equal(doc.querySelector('.og-bot-selector .og-avatar')?.textContent, 'OB')
      assert.ok(doc.body.textContent.includes('#ops-alerts'))
      assert.ok(doc.body.textContent.includes('Sam Patel'))
      assert.ok(doc.body.textContent.includes('RDS replica lag check'))
      assert.equal(doc.body.textContent.includes('Draft release note summary'), false)

      // Switch to unpaired Docs Bot -> single calm empty state CTA.
      doc.querySelector('[data-bot-trigger]')!.click()
      doc.querySelector('[data-bot-option="bot-docs"]')!.click()
      assert.equal(handle.getFocusedBotId(), 'bot-docs')
      assert.ok(doc.body.textContent.includes('Pair chat with Docs Bot'))
      assert.equal(doc.querySelector('[data-section-add="chats"]'), null)
    } finally {
      handle.dispose()
    }
  } finally {
    restore()
  }
})

test('panel rejects invalid avatar dataUri and falls back safely to initials tile', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    const snap = getScenarioSnapshot('connected')
    snap.bots[0] = {
      ...snap.bots[0],
      avatar: { kind: 'image', dataUri: 'javascript:alert(1)', backgroundColor: '#c9b8e8', source: 'synthetic' }
    }
    const { api } = makeMockFrameApi(snap)
    const handle = mountPanel(doc.body as unknown as HTMLElement, api)
    try {
      await flush()
      assert.equal(doc.querySelector('.og-bot-selector img.og-avatar-img'), null)
      assert.equal(doc.querySelector('.og-bot-selector .og-avatar')?.textContent, 'HB')
    } finally {
      handle.dispose()
    }
  } finally {
    restore()
  }
})

test('panel Move reassign stays on current bot with Undo and View jump link (Q1 & Q6)', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    let snap = getScenarioSnapshot('connected')
    const { api, calls } = makeMockFrameApi(snap, {
      'ui.reassignRouteBot': (input) => {
        const { routeId, botId } = input as { routeId: string; botId: string }
        const bot = snap.bots.find((b) => b.id === botId)!
        snap = {
          ...snap,
          routes: snap.routes.map((r) =>
            r.id === routeId ? { ...r, botId: bot.id, botName: bot.name } : r
          )
        }
        return snap
      }
    })
    const handle = mountPanel(doc.body as unknown as HTMLElement, api, { initialBotId: 'bot-ops' })
    try {
      await flush()

      const moveBtn = doc.querySelector('[data-row-focus="route:route-ops-alerts"]')!
      assert.equal(moveBtn.textContent, 'Move')
      moveBtn.click()
      const select = doc.querySelector('#og-move-route-ops-alerts')!
      assert.ok(select)
      // Escape cancels inline move and returns focus.
      select.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' }))
      assert.equal(doc.querySelector('#og-move-route-ops-alerts'), null)
      assert.equal(doc.activeElement, doc.querySelector('[data-row-focus="route:route-ops-alerts"]'))

      // Reopen and move #ops-alerts to Helper Bot -> requires explicit Confirm move (CODEX-08) and stays on Ops Bot!
      doc.querySelector('[data-row-focus="route:route-ops-alerts"]')!.click()
      const sel2 = doc.querySelector('#og-move-route-ops-alerts')!
      assert.ok(doc.body.textContent.includes('Starts fresh threads on the new bot.'))
      sel2.value = 'bot-helper'
      sel2.dispatchEvent(new FakeEvent('change'))
      assert.equal(calls.some((c) => c.name === 'ui.reassignRouteBot'), false, 'change alone must not reassign immediately')
      doc.querySelector('[data-focus-id="route-move-confirm-route-ops-alerts"]')!.click()
      await flush()

      assert.equal(handle.getFocusedBotId(), 'bot-ops')
      assert.ok(doc.body.textContent.includes('Moved #ops-alerts to Helper Bot'))
      assert.ok(calls.some((c) => c.name === 'ui.reassignRouteBot'))

      // Post-reassign Undo reverts #ops-alerts back to Ops Bot.
      doc.querySelector('[aria-label="Undo move #ops-alerts to Helper Bot"]')!.click()
      await flush()
      assert.equal(doc.body.textContent.includes('Moved #ops-alerts to Helper Bot'), false)
      assert.ok(doc.body.textContent.includes('#ops-alerts'))
      const revertCall = calls.filter((c) => c.name === 'ui.reassignRouteBot')[1]
      assert.deepEqual(revertCall?.input, { routeId: 'route-ops-alerts', botId: 'bot-ops' })

      // Move again and use jump link to switch focus to Helper Bot.
      doc.querySelector('[data-row-focus="route:route-ops-alerts"]')!.click()
      const sel3 = doc.querySelector('#og-move-route-ops-alerts')!
      sel3.value = 'bot-helper'
      sel3.dispatchEvent(new FakeEvent('change'))
      doc.querySelector('[data-focus-id="route-move-confirm-route-ops-alerts"]')!.click()
      await flush()

      const jump = doc.querySelector('.og-jump-link')!
      assert.ok(jump.textContent.includes('View Helper Bot'))
      jump.click()
      assert.equal(handle.getFocusedBotId(), 'bot-helper')
      assert.ok(doc.body.textContent.includes('#ops-alerts'))
    } finally {
      handle.dispose()
    }
  } finally {
    restore()
  }
})

test('panel inline undo pauses on hover/focus, restores on Undo, hands off focus on commit, and reports RPC errors', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    const timers = makeTimerHarness()
    let failRemove = false
    let snap = getScenarioSnapshot('connected')
    const { api, calls } = makeMockFrameApi(snap, {
      'ui.removeRoute': (input) => {
        if (failRemove) throw new Error('network down')
        const { routeId } = input as { routeId: string }
        snap = { ...snap, routes: snap.routes.filter((r) => r.id !== routeId) }
        return snap
      },
      'ui.removeAllowedUser': (input) => {
        const { routeId, userId } = input as { routeId: string; userId: string }
        snap = {
          ...snap,
          routes: snap.routes.map((r) =>
            r.id === routeId
              ? { ...r, allowedUsers: r.allowedUsers.filter((u) => u.id !== userId) }
              : r
          )
        }
        return snap
      }
    })
    const handle = mountPanel(doc.body as unknown as HTMLElement, api, {
      now: timers.now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      initialBotId: 'bot-ops'
    })
    try {
      await flush()

      // Soft-delete #ops-alerts -> keyboard click (detail=0) focuses Undo and pauses cleanly.
      doc.querySelector('[aria-label="Remove #ops-alerts"]')!.click()
      const undoBtn = doc.querySelector('[data-undo-key="route:route-ops-alerts"]')!
      assert.equal(doc.activeElement, undoBtn)

      // Mixed hover + focus: leaving pointer while still focused stays paused; leaving focus while hovered stays paused (CODEX-10 / AGY-02).
      const undoRow = doc.querySelector('[data-undo-row="route:route-ops-alerts"]')!
      undoRow.dispatchEvent(new FakeEvent('pointerenter'))
      undoRow.dispatchEvent(new FakeEvent('focusin'))
      undoRow.dispatchEvent(new FakeEvent('pointerleave'))
      await timers.advance(6000)
      assert.equal(calls.some((c) => c.name === 'ui.removeRoute'), false)
      undoRow.dispatchEvent(new FakeEvent('pointerenter'))
      undoRow.dispatchEvent(new FakeEvent('focusout', { relatedTarget: doc.body }))
      await timers.advance(6000)
      assert.equal(calls.some((c) => c.name === 'ui.removeRoute'), false)
      undoRow.dispatchEvent(new FakeEvent('pointerleave'))

      // Undo keeps row immediately.
      undoBtn.click()
      assert.equal(doc.querySelector('[data-undo-row="route:route-ops-alerts"]'), null)
      assert.equal(doc.querySelector('[role="status"]')?.textContent, 'Kept #ops-alerts')

      // Pointer click (detail=1) does NOT auto-focus Undo so countdown commits automatically without freezing (AGY-02).
      doc.querySelector('[aria-label="Remove Sam Patel from Ops Bot"]')!.dispatchEvent(new FakeEvent('click', { detail: 1 }))
      assert.ok(doc.body.textContent.includes('Removing Sam Patel'))
      assert.notEqual(doc.activeElement, doc.querySelector('[data-undo-key="user:bot-ops:users/100000000002"]'))
      await timers.advance(4100)
      assert.ok(calls.some((c) => c.name === 'ui.removeAllowedUser'))
      assert.equal(doc.querySelector('.og-main')!.textContent.includes('Sam Patel'), false)

      // RPC failure restores row with inline error copy after focusout resume.
      failRemove = true
      doc.querySelector('[aria-label="Remove #ops-alerts"]')!.click()
      doc.querySelector('[data-undo-row="route:route-ops-alerts"]')!.dispatchEvent(new FakeEvent('focusout', { relatedTarget: doc.body }))
      await timers.advance(4100)
      assert.ok(doc.body.textContent.includes('Could not remove #ops-alerts: network down'))
      assert.ok(doc.body.textContent.includes('#ops-alerts'))

      // Successful commit removing the last route via Remove now transitions to empty state and focuses its primary CTA.
      failRemove = false
      doc.querySelector('[aria-label="Remove #ops-alerts"]')!.click()
      doc.querySelector('[data-undo-now="route:route-ops-alerts"]')!.click()
      await flush()
      assert.equal(calls.filter((c) => c.name === 'ui.removeRoute').length, 2)
    } finally {
      handle.dispose()
    }
  } finally {
    restore()
  }
})

test('panel Active Threads search expands in place, filters bot threads, clears empty match, and returns focus on Esc', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    const { api } = makeMockFrameApi(getScenarioSnapshot('connected'))
    const handle = mountPanel(doc.body as unknown as HTMLElement, api, { initialBotId: 'bot-ops' })
    try {
      await flush()

      const searchBtn = doc.querySelector('[data-thread-search-btn]')!
      searchBtn.click()
      const input = doc.querySelector('#og-thread-search')!
      assert.equal(doc.activeElement, input)

      input.value = 'replica'
      input.dispatchEvent(new FakeEvent('input'))
      assert.ok(doc.body.textContent.includes('RDS replica lag check'))
      assert.equal(doc.body.textContent.includes('ALB 5xx spike triage'), false)
      assert.ok(doc.body.textContent.includes('1 of 2 · Read-only'))
      assert.equal(doc.querySelector('label[for="og-thread-search"]')?.textContent, 'Search Ops Bot threads')
      assert.equal(input.type, 'text')
      assert.equal(input.getAttribute('role'), 'searchbox')

      input.value = 'zzzz'
      input.dispatchEvent(new FakeEvent('input'))
      assert.ok(doc.body.textContent.includes('No matching threads'))
      const clearBtn = doc.querySelector('.og-empty-search button')!
      clearBtn.click()
      assert.equal(input.value, '')
      assert.ok(doc.body.textContent.includes('ALB 5xx spike triage'))

      input.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' }))
      assert.equal(doc.querySelector('#og-thread-search'), null)
      assert.equal(doc.activeElement, doc.querySelector('[data-thread-search-btn]'))
    } finally {
      handle.dispose()
    }
  } finally {
    restore()
  }
})

test('panel Connection <dialog> supports Check, Probe, Export, auth recovery (Q5), and Disconnect alertdialog', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    const snap = getScenarioSnapshot('connected')
    const { api, calls, savedFiles } = makeMockFrameApi(snap, {
      'ui.exportProfile': () => ({ suggestedName: 'orca-gchat-example.json', json: '{}' }),
      'probe.runtime': () => snap.lastProbe
    })
    const handle = mountPanel(doc.body as unknown as HTMLElement, api)
    try {
      await flush()

      doc.querySelector('[data-gear-trigger]')!.click()
      const dialog = doc.querySelector('dialog')!
      assert.equal(dialog.open, true)
      assert.equal(dialog.querySelector('h1')?.textContent, 'Connection')
      assert.ok(dialog.textContent.includes('5/5 Pass'))

      // Inline Check button & Runtime probe & Export profile
      dialog.querySelector('[aria-label="Check connection"]')!.click()
      await flush()
      assert.ok(calls.some((c) => c.name === 'ui.runCheck'))

      const probeBtn = dialog.querySelectorAll('button').find((b) => b.textContent === 'Run probe')!
      probeBtn.click()
      await flush()
      assert.ok(calls.some((c) => c.name === 'probe.runtime'))

      const exportBtn = dialog.querySelectorAll('button').find((b) => b.textContent === 'Export profile')!
      exportBtn.click()
      await flush()
      assert.equal(savedFiles.length, 1)
      assert.equal(savedFiles[0].suggestedName, 'orca-gchat-example.json')

      // Close × button and Escape cancel close dialog and return focus to Settings gear.
      dialog.querySelector('[aria-label="Close Connection settings"]')!.click()
      assert.equal(dialog.open, false)
      assert.equal(doc.activeElement, doc.querySelector('[data-gear-trigger]'))

      doc.querySelector('[data-gear-trigger]')!.click()
      assert.equal(dialog.open, true)
      dialog.dispatchEvent(new FakeEvent('cancel'))
      assert.equal(dialog.open, false)
      assert.equal(doc.activeElement, doc.querySelector('[data-gear-trigger]'))

      // Reopen for Disconnect: Escape dismisses confirmation group first before closing outer dialog (CODEX-26, AGY-13).
      doc.querySelector('[data-gear-trigger]')!.click()
      dialog.querySelector('[data-disconnect-trigger]')!.click()
      const confirmGroup = dialog.querySelector('[data-disconnect-confirm]')!
      assert.equal(confirmGroup.getAttribute('role'), 'group')
      assert.equal(confirmGroup.getAttribute('aria-describedby'), 'og-disc-desc')
      assert.ok(confirmGroup.textContent.includes('Disconnect @Orca Helper?'))
      assert.ok(confirmGroup.textContent.includes('2 paired conversations'))
      assert.equal(doc.activeElement, dialog.querySelector('[data-disconnect-cancel]'))
      dialog.dispatchEvent(new FakeEvent('cancel'))
      assert.equal(dialog.open, true)
      assert.equal(dialog.querySelector('[data-disconnect-confirm]'), null)
      assert.equal(doc.activeElement, dialog.querySelector('[data-disconnect-trigger]'))

      dialog.querySelector('[data-disconnect-trigger]')!.click()
      dialog.querySelector('[data-disconnect-cancel]')!.click()
      assert.equal(dialog.querySelector('[data-disconnect-confirm]'), null)
      assert.equal(doc.activeElement, dialog.querySelector('[data-disconnect-trigger]'))

      dialog.querySelector('[data-disconnect-trigger]')!.click()
      const confirm = dialog.querySelector('[data-disconnect-confirm]')!.querySelectorAll('button').find((b) => b.textContent === 'Disconnect @Orca Helper')!
      confirm.click()
      await flush()
      assert.ok(calls.some((c) => c.name === 'ui.disconnect'))
      assert.equal(dialog.open, false)
      // Persistent polite live region exists inside dialog (CODEX-13).
      assert.ok(dialog.querySelector('[role="status"]'))
    } finally {
      handle.dispose()
    }

    // Light-dismiss fallback when HTMLDialogElement.closedBy is unsupported.
    const fbDom = setupFakeDom({ supportClosedBy: false })
    try {
      const fbApi = makeMockFrameApi(getScenarioSnapshot('connected'))
      const fbHandle = mountPanel(fbDom.doc.body as unknown as HTMLElement, fbApi.api, { initialOpenDialog: true })
      try {
        await flush()
        const dlg = fbDom.doc.querySelector('dialog')!
        assert.equal(dlg.open, true)
        // Click inside dialog card rect -> stays open.
        dlg.dispatchEvent(new FakeEvent('pointerdown', { clientX: 50, clientY: 50 }))
        dlg.dispatchEvent(new FakeEvent('pointerup', { clientX: 50, clientY: 50 }))
        assert.equal(dlg.open, true)
        // Click outside dialog card rect -> closes and restores focus to gear.
        dlg.dispatchEvent(new FakeEvent('pointerdown', { clientX: 5, clientY: 5 }))
        dlg.dispatchEvent(new FakeEvent('pointerup', { clientX: 5, clientY: 5 }))
        assert.equal(dlg.open, false)
        assert.equal(fbDom.doc.activeElement, fbDom.doc.querySelector('[data-gear-trigger]'))
      } finally {
        fbHandle.dispose()
      }
    } finally {
      fbDom.restore()
    }

    // Check Q5 auth recovery callout sits before App & host on connected-check-error and triggers ui.healthFix.
    const errApi = makeMockFrameApi(getScenarioSnapshot('connected-check-error'))
    const errHandle = mountPanel(doc.body as unknown as HTMLElement, errApi.api, { initialOpenDialog: true })
    try {
      await flush()
      const dlg = doc.querySelector('dialog')!
      const errText = dlg.textContent
      assert.ok(errText.indexOf('Keyless sign-in expired') < errText.indexOf('App & host'))
      const signInBtn = dlg.querySelectorAll('button').find((b) => b.textContent.includes('Sign in again'))!
      signInBtn.click()
      await flush()
      assert.ok(errApi.calls.some((c) => c.name === 'ui.healthFix' && (c.input as { action: string }).action === 'signin'))
    } finally {
      errHandle.dispose()
    }

    // Check Retry host health fix on connected-remote-offline.
    const offApi = makeMockFrameApi(getScenarioSnapshot('connected-remote-offline'))
    const offHandle = mountPanel(doc.body as unknown as HTMLElement, offApi.api, { initialBotId: 'bot-ops' })
    try {
      await flush()
      const retryBtn = doc.querySelectorAll('button').find((b) => b.textContent === 'Retry host')!
      retryBtn.click()
      await flush()
      assert.ok(offApi.calls.some((c) => c.name === 'ui.healthFix' && (c.input as { action: string }).action === 'retry-host'))
    } finally {
      offHandle.dispose()
    }
  } finally {
    restore()
  }
})

test('panel Setup Steps 1–3, collision, pairing Copy feedback (Q7), confirm/reject, himmes takeover, and theme switching', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    const timers = makeTimerHarness()

    // Setup Step 1: bot radio, manual project ID validation, Set up & continue, import disclosure.
    const s1Api = makeMockFrameApi(getScenarioSnapshot('setup-step1'))
    const s1Handle = mountPanel(doc.body as unknown as HTMLElement, s1Api.api)
    try {
      await flush()
      assert.ok(doc.body.textContent.includes('Step 1 of 3'))
      const opsRadio = doc.querySelector('input[value="bot-ops"]')!
      opsRadio.checked = true
      opsRadio.dispatchEvent(new FakeEvent('change'))
      await flush()
      assert.ok(s1Api.calls.some((c) => c.name === 'ui.selectBot' && (c.input as { botId: string }).botId === 'bot-ops'))

      // Manual project validation marks invalid IDs.
      const toggleManual = doc.querySelectorAll('button').find((b) => b.textContent === 'Enter project ID manually')!
      toggleManual.click()
      const manInput = doc.querySelector('#og-manual-proj')!
      manInput.value = 'BAD!'
      manInput.dispatchEvent(new FakeEvent('input'))
      assert.equal(manInput.getAttribute('aria-invalid'), 'true')
      manInput.value = 'example-gchat-project'
      manInput.dispatchEvent(new FakeEvent('input'))
      assert.equal(manInput.getAttribute('aria-invalid'), 'false')
      doc.querySelectorAll('button').find((b) => b.textContent === 'Check project')!.click()
      await flush()
      assert.ok(s1Api.calls.some((c) => c.name === 'ui.selectProject'))

      // Primary CTA triggers ui.startProvision.
      doc.querySelectorAll('button').find((b) => b.textContent === 'Set up & continue')!.click()
      await flush()
      assert.ok(s1Api.calls.some((c) => c.name === 'ui.startProvision'))

      // Import config path triggers ui.importConfig.
      const impInput = doc.querySelector('#og-import-path')!
      impInput.value = '~/.himmes/config.toml'
      impInput.dispatchEvent(new FakeEvent('input'))
      doc.querySelectorAll('button').find((b) => b.textContent === 'Import')!.click()
      await flush()
      assert.ok(s1Api.calls.some((c) => c.name === 'ui.importConfig'))
    } finally {
      s1Handle.dispose()
    }

    // Setup Step 1 collision: Use existing app and Pick another project (focuses chooser without auto-selecting).
    const colApi = makeMockFrameApi(getScenarioSnapshot('setup-collision'))
    const colHandle = mountPanel(doc.body as unknown as HTMLElement, colApi.api)
    try {
      await flush()
      // Check project button must NOT appear in dropdown mode (CODEX-16, AGY-03).
      assert.equal(
        doc.querySelectorAll('button').find((b) => b.textContent === 'Check project'),
        undefined
      )
      doc.querySelectorAll('button').find((b) => b.textContent === 'Use existing app')!.click()
      await flush()
      assert.ok(
        colApi.calls.some(
          (c) => c.name === 'ui.startProvision' && (c.input as { useExistingApp?: boolean }).useExistingApp === true
        )
      )
      doc.querySelectorAll('button').find((b) => b.textContent === 'Pick another project')!.click()
      await flush()
      assert.equal(doc.activeElement?.id, 'og-proj-select')
      assert.equal(colApi.calls.some((c) => c.name === 'ui.selectProject'), false)
      assert.ok(doc.body.textContent.includes('Pick another project or reuse the existing app.'))
    } finally {
      colHandle.dispose()
    }

    // Setup Step 1 empty projects falls back cleanly to manual mode with matched label (CODEX-16, AGY-03).
    const emptyProjSnap = {
      ...getScenarioSnapshot('setup-step1'),
      projects: [],
      selectedProjectId: null,
      preflight: { state: 'idle' as const, authMode: 'sa-key' as const, summary: 'Select a project' }
    }
    const emptyProjApi = makeMockFrameApi(emptyProjSnap)
    const emptyProjHandle = mountPanel(doc.body as unknown as HTMLElement, emptyProjApi.api)
    try {
      await flush()
      assert.equal(doc.querySelector('label[for="og-manual-proj"]')?.textContent, 'Project ID')
      assert.equal(doc.querySelector('[data-focus-id="setup-toggle-manual"]'), null)
      const inp = doc.querySelector('#og-manual-proj')!
      inp.value = 'bad-'
      inp.dispatchEvent(new FakeEvent('input'))
      assert.equal(inp.getAttribute('aria-invalid'), 'true')
      assert.ok(doc.querySelector('#og-manual-proj-err')?.textContent.includes('trailing hyphen'))
    } finally {
      emptyProjHandle.dispose()
    }

    // Setup Step 2 provisioning: progressbar, cancel, and failed retry.
    const provSnap = getScenarioSnapshot('setup-provisioning')
    const provApi = makeMockFrameApi(provSnap)
    const provHandle = mountPanel(doc.body as unknown as HTMLElement, provApi.api)
    try {
      await flush()
      assert.ok(doc.body.textContent.includes('Step 2 of 3'))
      assert.ok(doc.querySelector('[role="progressbar"]'))
      doc.querySelectorAll('button').find((b) => b.textContent === 'Cancel')!.click()
      await flush()
      assert.ok(provApi.calls.some((c) => c.name === 'ui.cancelProvision'))
      provApi.emitPlugin('ui.updated', {
        ...provSnap,
        provisionJob: { ...provSnap.provisionJob!, status: 'failed', error: 'API timeout' }
      })
      doc.querySelectorAll('button').find((b) => b.textContent === 'Retry step')!.click()
      await flush()
      assert.ok(provApi.calls.some((c) => c.name === 'ui.retryProvision'))
    } finally {
      provHandle.dispose()
    }

    // Setup Step 3 pairing copy feedback (Q7).
    let copyResult = true
    const pairApi = makeMockFrameApi(getScenarioSnapshot('setup-pairing'))
    const pairHandle = mountPanel(doc.body as unknown as HTMLElement, pairApi.api, {
      now: timers.now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      copyText: async () => copyResult
    })
    try {
      await flush()
      assert.ok(doc.body.textContent.includes('Step 3 of 3'))
      assert.equal(doc.querySelector('[role="group"][aria-labelledby="og-pair-code-lbl"]') !== null, true)
      doc.querySelector('[aria-label="Copy pairing code"]')!.click()
      await flush()
      assert.equal(doc.querySelector('.og-status-line')?.hidden, false)
      assert.equal(doc.querySelector('.og-status-line')?.textContent, 'Copied')
      assert.equal(doc.querySelector('[role="status"]')?.textContent, 'Copied pairing code')
      await timers.advance(1600)
      assert.equal(doc.querySelector('.og-status-line')?.hidden, true)

      // Copy failure announces polite recovery hint.
      copyResult = false
      doc.querySelector('[aria-label="Copy pairing code"]')!.click()
      await flush()
      assert.ok(doc.querySelector('[role="status"]')?.textContent.includes('Copy failed'))
    } finally {
      pairHandle.dispose()
    }

    // Setup Step 3 confirm destination: Reject & Confirm & test.
    const confApi = makeMockFrameApi(getScenarioSnapshot('setup-confirm'))
    const confHandle = mountPanel(doc.body as unknown as HTMLElement, confApi.api)
    try {
      await flush()
      assert.ok(doc.body.textContent.includes('Confirm destination'))
      doc.querySelector('[aria-label="Reject pairing"]')!.click()
      await flush()
      assert.ok(
        confApi.calls.some((c) => c.name === 'ui.confirmPairing' && (c.input as { approve: boolean }).approve === false)
      )
      doc.querySelector('[aria-label="Confirm & test destination reply"]')!.click()
      await flush()
      assert.ok(
        confApi.calls.some((c) => c.name === 'ui.confirmPairing' && (c.input as { approve: boolean }).approve === true)
      )
    } finally {
      confHandle.dispose()
    }

    // himmes paused: locked listener switch + popup takeover checkbox gating + resume + Keep paused + theme.
    let himmesSnap = getScenarioSnapshot('import-himmes-paused')
    const himmesApi = makeMockFrameApi(himmesSnap, {
      'ui.setHimmesStrategy': (input) => {
        const { strategy, takeoverConfirmed } = input as { strategy: 'coexist' | 'takeover'; takeoverConfirmed?: boolean }
        himmesSnap = {
          ...himmesSnap,
          importState: { ...himmesSnap.importState!, himmesStrategy: strategy, takeoverConfirmed: Boolean(takeoverConfirmed) }
        }
        return himmesSnap
      },
      'ui.toggleListener': (input) => {
        const { active } = input as { active: boolean }
        himmesSnap = {
          ...himmesSnap,
          status: active ? 'connected' : 'paused',
          importState: active ? null : himmesSnap.importState,
          connection: himmesSnap.connection
            ? { ...himmesSnap.connection, desiredState: active ? 'running' : 'paused' }
            : null
        }
        return himmesSnap
      }
    })
    const himmesHandle = mountPanel(doc.body as unknown as HTMLElement, himmesApi.api, { initialOpenDialog: true })
    try {
      await flush()
      const sw = doc.querySelector('[role="switch"]')!
      assert.equal(sw.disabled, true)
      const takeoverRadio = doc.querySelector('input[value="takeover"]')!
      takeoverRadio.checked = true
      takeoverRadio.dispatchEvent(new FakeEvent('change'))
      await flush()
      let resumeBtn = doc.querySelector('dialog')!.querySelectorAll('button').find((b) => b.textContent === 'Take over & resume')!
      assert.equal(resumeBtn.disabled, true)

      const keepPaused = doc.querySelector('dialog')!.querySelectorAll('button').find((b) => b.textContent === 'Keep paused')!
      keepPaused.click()
      assert.equal(doc.querySelector('dialog')!.open, false)

      // Reopen dialog, check takeover confirmation checkbox -> enables CTA -> resumes & closes dialog.
      doc.querySelector('[data-gear-trigger]')!.click()
      const cb = doc.querySelector('dialog input[type="checkbox"]')!
      cb.checked = true
      cb.dispatchEvent(new FakeEvent('change'))
      await flush()
      assert.ok(
        himmesApi.calls.some(
          (c) =>
            c.name === 'ui.setHimmesStrategy' &&
            (c.input as { takeoverConfirmed?: boolean }).takeoverConfirmed === true
        )
      )
      resumeBtn = doc.querySelector('dialog')!.querySelectorAll('button').find((b) => b.textContent === 'Take over & resume')!
      assert.equal(resumeBtn.disabled, false)
      resumeBtn.click()
      await flush()
      assert.ok(
        himmesApi.calls.some((c) => c.name === 'ui.toggleListener' && (c.input as { active: boolean }).active === true)
      )
      assert.equal(doc.querySelector('dialog')!.open, false)

      // Theme switching toggles html.light / html.dark.
      himmesApi.emitFrame('theme', { colorScheme: 'light' })
      assert.equal(doc.documentElement.classList.contains('light'), true)
      himmesApi.emitFrame('theme', { colorScheme: 'dark' })
      assert.equal(doc.documentElement.classList.contains('dark'), true)
    } finally {
      himmesHandle.dispose()
    }
  } finally {
    restore()
  }
})

test('panel integrates cleanly with real worker mountWorker for connected scenario roundtrip', async () => {
  const { doc, restore } = setupFakeDom()
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    storage: { 'ui.scenario': 'connected' }
  })
  const worker = await mountWorker(workerMain, { host })
  try {
    const api: OrcaFrameApiLike = {
      plugin: {
        request: async <T>(name: string, input?: unknown) =>
          (await worker.request(name as 'ui.snapshot', input as never)) as T,
        on: () => ({ dispose: () => {} })
      }
    }
    const handle = mountPanel(doc.body as unknown as HTMLElement, api)
    try {
      for (let i = 0; i < 20 && !handle.getSnapshot(); i++) {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.equal(handle.getSnapshot()?.status, 'connected')
      assert.equal(handle.getFocusedBotId(), 'bot-helper')
    } finally {
      handle.dispose()
    }
  } finally {
    await worker.deactivate()
    restore()
  }
})

test('panel remediations: needs-console priority, coexist sign-in, desiredState switch, in-place Copy focus, and img error fallback', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    // 1. needs-console wins over paused saved connection (CODEX-04).
    const ncSnap = {
      ...getScenarioSnapshot('connected-paused'),
      provisionJob: {
        jobId: 'job-nc',
        status: 'needs-console' as const,
        percent: 100,
        stages: [{ id: 'apis' as const, label: 'Enable Google APIs', status: 'done' as const }],
        consoleUrl: 'https://console.cloud.google.com/apis/api/chat.googleapis.com',
        consoleItems: [{ label: 'Topic', value: 'projects/p/topics/t' }]
      }
    }
    const ncApi = makeMockFrameApi(ncSnap)
    const ncHandle = mountPanel(doc.body as unknown as HTMLElement, ncApi.api)
    try {
      await flush()
      assert.ok(doc.body.textContent.includes('Configuring Google Chat'))
      assert.ok(doc.body.textContent.includes('Continue to pairing'))
      doc.querySelectorAll('button').find((b) => b.textContent === 'Continue to pairing')!.click()
      await flush()
      assert.ok(ncApi.calls.some((c) => c.name === 'ui.startPairing'))
    } finally {
      ncHandle.dispose()
    }

    // 2. himmes coexist without signed-in Google account offers Sign in button (CODEX-07).
    const hmSnap = {
      ...getScenarioSnapshot('import-himmes-paused'),
      gcloudSignedInAccount: null
    }
    const hmApi = makeMockFrameApi(hmSnap)
    const hmHandle = mountPanel(doc.body as unknown as HTMLElement, hmApi.api, { initialOpenDialog: true })
    try {
      await flush()
      const dlg = doc.querySelector('dialog')!
      assert.ok(dlg.textContent.includes('Sign in to Google Cloud'))
      const resumeBtn = dlg.querySelectorAll('button').find((b) => b.textContent === 'Create & resume')!
      assert.equal(resumeBtn.disabled, true)
      dlg.querySelector('[data-focus-id="himmes-signin-btn"]')!.click()
      await flush()
      assert.ok(hmApi.calls.some((c) => c.name === 'ui.gcloudSignIn'))
    } finally {
      hmHandle.dispose()
    }

    // 3. connected-check-error with desiredState=running keeps listener switch On so user can pause it (CODEX-11).
    const errApi = makeMockFrameApi(getScenarioSnapshot('connected-check-error'))
    const errHandle = mountPanel(doc.body as unknown as HTMLElement, errApi.api)
    try {
      await flush()
      const sw = doc.querySelector('[role="switch"]')!
      assert.equal(sw.getAttribute('aria-checked'), 'true')
      sw.click()
      await flush()
      assert.ok(errApi.calls.some((c) => c.name === 'ui.toggleListener' && (c.input as { active: boolean }).active === false))
    } finally {
      errHandle.dispose()
    }

    // 4. Copy pairing code updates in place without stealing focus (AGY-01, CODEX-20).
    const timers = makeTimerHarness()
    const pairApi = makeMockFrameApi(getScenarioSnapshot('setup-pairing'))
    const pairHandle = mountPanel(doc.body as unknown as HTMLElement, pairApi.api, {
      now: timers.now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      copyText: async () => true
    })
    try {
      await flush()
      const copyBtn = doc.querySelector('[data-focus-id="pair-copy-btn"]')!
      copyBtn.focus()
      copyBtn.click()
      await flush()
      assert.equal(doc.activeElement, copyBtn)
      assert.equal(doc.querySelector('.og-status-line')?.hidden, false)
    } finally {
      pairHandle.dispose()
    }

    // 5. Image error event falls back once to initials tile (CODEX-39).
    const imgApi = makeMockFrameApi(getScenarioSnapshot('connected'))
    const imgHandle = mountPanel(doc.body as unknown as HTMLElement, imgApi.api)
    try {
      await flush()
      const img = doc.querySelector('.og-bot-selector img.og-avatar-img')!
      img.dispatchEvent(new FakeEvent('error'))
      assert.equal(doc.querySelector('.og-bot-selector .og-avatar')?.textContent, 'HB')
    } finally {
      imgHandle.dispose()
    }
  } finally {
    restore()
  }
})

test('panel Step 1 enforces sign-in first when signed out or expired, then switches to project dropdown and Switch button', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    const loadedProjects = [
      { id: 'example-gchat-project', number: '123456789012', displayName: 'Example Chat' }
    ]

    // 1. Signed-out: hides manual Project ID input, shows Sign in with Google, snaps to dropdown after sign-in.
    const signedOutSnap = {
      ...getScenarioSnapshot('setup-step1'),
      gcloudSignedInAccount: null,
      projects: [],
      selectedProjectId: null,
      preflight: { state: 'idle' as const, authMode: 'keyless' as const, summary: 'Select a bot and project' }
    }
    const soApi = makeMockFrameApi(signedOutSnap, {
      'ui.gcloudSignIn': async () => ({
        ...signedOutSnap,
        gcloudSignedInAccount: 'alex@example.com',
        projects: loadedProjects,
        inlineFeedback: { tone: 'success' as const, text: 'Signed in as alex@example.com' }
      })
    })
    const soHandle = mountPanel(doc.body as unknown as HTMLElement, soApi.api)
    try {
      await flush()
      assert.equal(doc.querySelector('#og-manual-proj'), null)
      assert.equal(doc.querySelector('#og-proj-select'), null)
      const signInBtn = doc.querySelector('[data-focus-id="setup-signin-btn"]')!
      assert.ok(signInBtn.textContent.includes('Sign in with Google'))
      assert.ok(doc.body.textContent.includes('Sign in to Google Cloud first.'))
      signInBtn.click()
      await flush()
      assert.ok(soApi.calls.some((c) => c.name === 'ui.gcloudSignIn'))
      assert.ok(doc.querySelector('#og-proj-select'))
      assert.equal(doc.querySelector('#og-manual-proj'), null)
      assert.ok(doc.querySelector('[data-focus-id="setup-switch-account"]'))
    } finally {
      soHandle.dispose()
    }

    // 2. Expired session: shows Expired badge + Sign in again, hides manual Project ID input, restores dropdown on sign-in.
    const expiredSnap = {
      ...getScenarioSnapshot('setup-step1'),
      gcloudSignedInAccount: 'alex@example.com',
      projects: [],
      selectedProjectId: null,
      preflight: {
        state: 'signed-out' as const,
        authMode: 'keyless' as const,
        summary: 'Google Cloud session expired. Sign in again to list projects.'
      }
    }
    const exApi = makeMockFrameApi(expiredSnap, {
      'ui.gcloudSignIn': async () => ({
        ...expiredSnap,
        projects: loadedProjects,
        preflight: { state: 'idle' as const, authMode: 'keyless' as const, summary: 'Select a project' },
        inlineFeedback: { tone: 'success' as const, text: 'Signed in as alex@example.com' }
      })
    })
    const exHandle = mountPanel(doc.body as unknown as HTMLElement, exApi.api)
    try {
      await flush()
      assert.equal(doc.querySelector('#og-manual-proj'), null)
      assert.ok(doc.body.textContent.includes('Expired'))
      const retryBtn = doc.querySelector('[data-focus-id="setup-signin-btn"]')!
      assert.ok(retryBtn.textContent.includes('Sign in again'))
      retryBtn.click()
      await flush()
      assert.ok(doc.querySelector('#og-proj-select'))
      assert.equal(doc.querySelector('#og-manual-proj'), null)
    } finally {
      exHandle.dispose()
    }

    // 3. Signed-in with projects: shows dropdown + Switch button.
    const readyApi = makeMockFrameApi(getScenarioSnapshot('setup-step1'))
    const readyHandle = mountPanel(doc.body as unknown as HTMLElement, readyApi.api)
    try {
      await flush()
      assert.ok(doc.querySelector('#og-proj-select'))
      const sw = doc.querySelector('[data-focus-id="setup-switch-account"]')!
      assert.equal(sw.getAttribute('aria-label'), 'Switch Google account')
    } finally {
      readyHandle.dispose()
    }

    // 4. Missing gcloud CLI: detected via preflight.state === 'cli-missing', shows install guide + Check again.
    const missingCliSnap = {
      ...getScenarioSnapshot('setup-step1'),
      platform: 'darwin',
      gcloudSignedInAccount: null,
      projects: [],
      selectedProjectId: null,
      preflight: {
        state: 'cli-missing' as const,
        authMode: 'keyless' as const,
        summary: 'Google Cloud CLI (gcloud) is not installed.'
      }
    }
    const cliApi = makeMockFrameApi(missingCliSnap)
    const cliHandle = mountPanel(doc.body as unknown as HTMLElement, cliApi.api)
    try {
      await flush()
      assert.ok(doc.body.textContent.includes('Google Cloud CLI required'))
      assert.ok(doc.body.textContent.includes('brew install --cask gcloud-cli'))
      assert.ok(doc.body.textContent.includes('Install Google Cloud CLI first.'))
      assert.equal(doc.querySelector('#og-manual-proj'), null)
      assert.equal(doc.querySelector('[data-focus-id="setup-signin-btn"]'), null)
      assert.ok(doc.querySelector('[data-focus-id="setup-install-gcloud"]'))
      assert.ok(doc.querySelector('[data-focus-id="setup-recheck-gcloud"]'))
    } finally {
      cliHandle.dispose()
    }
  } finally {
    restore()
  }
})

test('GCP-10, GCP-32, GCP-46: cli-missing detects state strictly, shows cliErrorReason, per-OS install copy, and OS-neutral wording', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    // 1. state: 'error' with "not installed" text must NOT trigger cli-missing (regex removed).
    const errorNotCliSnap = {
      ...getScenarioSnapshot('setup-step1'),
      preflight: {
        state: 'error' as const,
        projectId: 'example-gchat-project',
        authMode: 'sa-key' as const,
        summary: 'Some backend dependency is not installed.'
      }
    }
    const eApi = makeMockFrameApi(errorNotCliSnap)
    const eHandle = mountPanel(doc.body as unknown as HTMLElement, eApi.api)
    try {
      await flush()
      assert.equal(doc.body.textContent.includes('Google Cloud CLI required'), false)
      assert.ok(doc.body.textContent.includes('Some backend dependency is not installed.'))
    } finally {
      eHandle.dispose()
    }

    // 2. cli-missing with cliErrorReason displays exact reason instead of generic install commands.
    const reasonSnap = {
      ...getScenarioSnapshot('setup-step1'),
      platform: 'darwin',
      gcloudSignedInAccount: null,
      projects: [],
      selectedProjectId: null,
      preflight: {
        state: 'cli-missing' as const,
        authMode: 'keyless' as const,
        cliErrorReason: 'Configured gcloudBinPath "/custom/bin/gcloud" does not exist.',
        summary: 'Google Cloud CLI unavailable'
      }
    }
    const rApi = makeMockFrameApi(reasonSnap)
    const rHandle = mountPanel(doc.body as unknown as HTMLElement, rApi.api)
    try {
      await flush()
      assert.equal(
        doc.querySelector('[data-cli-error-reason]')?.textContent,
        'Configured gcloudBinPath "/custom/bin/gcloud" does not exist.'
      )
      assert.equal(doc.body.textContent.includes('brew install'), false)
    } finally {
      rHandle.dispose()
    }

    // 3. Per-OS install copy: linux and win32 (never brew).
    for (const [os, expectSub] of [
      ['linux', 'snap install google-cloud-cli'],
      ['win32', 'Windows installer']
    ] as const) {
      const osSnap = {
        ...getScenarioSnapshot('setup-step1'),
        platform: os,
        gcloudSignedInAccount: null,
        projects: [],
        selectedProjectId: null,
        preflight: {
          state: 'cli-missing' as const,
          authMode: 'keyless' as const,
          summary: 'Google Cloud CLI required'
        }
      }
      const oApi = makeMockFrameApi(osSnap)
      const oHandle = mountPanel(doc.body as unknown as HTMLElement, oApi.api)
      try {
        await flush()
        assert.ok(doc.body.textContent.includes(expectSub), `${os}: expected ${expectSub}`)
        assert.equal(doc.body.textContent.includes('brew install'), false, `${os}: unexpected brew`)
      } finally {
        oHandle.dispose()
      }
    }

    // 4. OS-neutral credential store wording on linux vs Keychain on darwin.
    const linuxConn = { ...getScenarioSnapshot('connected'), platform: 'linux' }
    const lApi = makeMockFrameApi(linuxConn)
    const lHandle = mountPanel(doc.body as unknown as HTMLElement, lApi.api, { initialOpenDialog: true })
    try {
      await flush()
      const dlg = doc.querySelector('dialog')!
      assert.ok(dlg.textContent.includes('Saved in secure credential store'))
      assert.equal(dlg.textContent.includes('Keychain'), false)
    } finally {
      lHandle.dispose()
    }

    const macConn = { ...getScenarioSnapshot('connected'), platform: 'darwin' }
    const mApi = makeMockFrameApi(macConn)
    const mHandle = mountPanel(doc.body as unknown as HTMLElement, mApi.api, { initialOpenDialog: true })
    try {
      await flush()
      const dlg = doc.querySelector('dialog')!
      assert.ok(dlg.textContent.includes('Saved in Keychain'))
    } finally {
      mHandle.dispose()
    }
  } finally {
    restore()
  }
})

test('GCP-11, GCP-33, GCP-41 (Audit #16): RPC timeouts, loginJob banner/cancel/single-flight, and visible errors for healthFix and toggleListener', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    // 1. Explicit RPC timeouts for selectProject (60_000), startProvision (60_000), and gcloudSignIn (310_000).
    const s1Snap = {
      ...getScenarioSnapshot('setup-step1'),
      gcloudSignedInAccount: null,
      projects: [],
      selectedProjectId: null,
      preflight: { state: 'signed-out' as const, authMode: 'keyless' as const, summary: 'Sign in' }
    }
    const s1Api = makeMockFrameApi(s1Snap, {
      'ui.gcloudSignIn': () => getScenarioSnapshot('setup-step1')
    })
    const s1Handle = mountPanel(doc.body as unknown as HTMLElement, s1Api.api)
    try {
      await flush()
      doc.querySelector('[data-focus-id="setup-signin-btn"]')!.click()
      await flush()
      const signInCall = s1Api.calls.find((c) => c.name === 'ui.gcloudSignIn')
      assert.equal(signInCall?.options?.timeoutMs, 310_000)

      const projSel = doc.querySelector('#og-proj-select')!
      projSel.value = 'example-sandbox-dev'
      projSel.dispatchEvent(new FakeEvent('change'))
      await flush()
      const selectCall = s1Api.calls.find((c) => c.name === 'ui.selectProject')
      assert.equal(selectCall?.options?.timeoutMs, 60_000)

      doc.querySelector('[data-focus-id="setup-continue-btn"]')!.click()
      await flush()
      const provCall = s1Api.calls.find((c) => c.name === 'ui.startProvision')
      assert.equal(provCall?.options?.timeoutMs, 60_000)
    } finally {
      s1Handle.dispose()
    }

    // 2. Collision Use existing app also uses 60_000 timeout.
    const colApi = makeMockFrameApi(getScenarioSnapshot('setup-collision'))
    const colHandle = mountPanel(doc.body as unknown as HTMLElement, colApi.api)
    try {
      await flush()
      doc.querySelector('[data-focus-id="setup-reuse-app"]')!.click()
      await flush()
      const reuseCall = colApi.calls.find((c) => c.name === 'ui.startProvision')
      assert.equal(reuseCall?.options?.timeoutMs, 60_000)
    } finally {
      colHandle.dispose()
    }

    // 3. loginJob running banner, disabled duplicate sign-in button, and Cancel invoking ui.cancelSignIn.
    const loginRunningSnap = {
      ...getScenarioSnapshot('setup-step1'),
      gcloudSignedInAccount: null,
      projects: [],
      selectedProjectId: null,
      preflight: { state: 'signed-out' as const, authMode: 'keyless' as const, summary: 'Sign in' },
      loginJob: { status: 'running' as const, startedAt: 1_798_448_000_000 }
    }
    const lrApi = makeMockFrameApi(loginRunningSnap)
    const lrHandle = mountPanel(doc.body as unknown as HTMLElement, lrApi.api)
    try {
      await flush()
      const banner = doc.querySelector('[data-login-banner]')!
      assert.ok(banner)
      assert.ok(banner.textContent.includes('Signing in in your browser…'))
      const signInBtn = doc.querySelector('[data-focus-id="setup-signin-btn"]')!
      assert.equal(signInBtn.disabled, true)
      signInBtn.click()
      await flush()
      assert.equal(lrApi.calls.filter((c) => c.name === 'ui.gcloudSignIn').length, 0)

      doc.querySelector('[data-cancel-signin]')!.click()
      await flush()
      assert.ok(lrApi.calls.some((c) => c.name === 'ui.cancelSignIn'))
    } finally {
      lrHandle.dispose()
    }

    // 4. ui.healthFix(signin) uses 310_000 timeout, renders Sign in again in workspace, and surfaces errors visibly (GCP-03, GCP-11, GCP-41).
    let failToggle = true
    const errApi = makeMockFrameApi(getScenarioSnapshot('connected-check-error'), {
      'ui.healthFix': () => ({
        ...getScenarioSnapshot('connected-check-error'),
        inlineFeedback: { tone: 'danger' as const, text: 'Browser login failed: popup blocked' }
      }),
      'ui.toggleListener': () => {
        if (failToggle) throw new Error('Listener cannot start: missing credentials')
        return {
          ...getScenarioSnapshot('connected-check-error'),
          inlineFeedback: { tone: 'warning' as const, text: 'Listener remained paused due to auth error' }
        }
      }
    })
    const errHandle = mountPanel(doc.body as unknown as HTMLElement, errApi.api)
    try {
      await flush()
      // Workspace itself shows Sign in again button for fixAction === 'signin'.
      const wsBtn = doc.querySelector('[data-focus-id="workspace-auth-fix-btn"]')!
      assert.ok(wsBtn.textContent.includes('Sign in again'))
      wsBtn.click()
      await flush()
      const fixCall = errApi.calls.find((c) => c.name === 'ui.healthFix')
      assert.equal(fixCall?.options?.timeoutMs, 310_000)
      // Visible error text in workspace (not only SR live region).
      assert.ok(doc.querySelector('[data-workspace-auth-fix]')!.textContent.includes('Browser login failed: popup blocked'))

      // Toggle listener thrown error is rendered visibly in header.
      doc.querySelector('[data-focus-id="top-listener-switch"]')!.click()
      await flush()
      assert.ok(doc.querySelector('[data-listener-error]')!.textContent.includes('Listener cannot start: missing credentials'))

      // Toggle listener warning inlineFeedback is also rendered visibly.
      failToggle = false
      doc.querySelector('[data-focus-id="top-listener-switch"]')!.click()
      await flush()
      assert.ok(doc.querySelector('[data-listener-error]')!.textContent.includes('Listener remained paused due to auth error'))
    } finally {
      errHandle.dispose()
    }
  } finally {
    restore()
  }
})

test('GCP-15, GCP-26, GCP-46: replace-key and restart-listener health fixes show per-action busy labels (never Signing in…)', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    let resolveFix: (() => void) | null = null
    const snap = getScenarioSnapshot('connected-check-error')
    snap.health = {
      checkedAt: 1_798_448_000_000,
      allPassed: false,
      items: [
        { id: 'orca', label: 'Orca CLI & bots', status: 'pass', detail: 'OK' },
        {
          id: 'auth',
          label: 'Service account key revoked',
          status: 'fail',
          detail: 'Stored key was rejected by Google.',
          fixAction: 'replace-key',
          fixLabel: 'Replace key'
        },
        { id: 'pubsub', label: 'Event stream permission', status: 'pass', detail: 'OK' },
        {
          id: 'loop',
          label: 'Listener loop stopped',
          status: 'fail',
          detail: 'Pull loop exited unexpectedly.',
          fixAction: 'restart-listener',
          fixLabel: 'Restart listener'
        },
        { id: 'membership', label: 'Chat membership', status: 'pass', detail: 'OK' }
      ]
    }
    const apiWrap = makeMockFrameApi(snap, {
      'ui.healthFix': () =>
        new Promise((resolve) => {
          resolveFix = () => resolve(snap)
        })
    })
    const handle = mountPanel(doc.body as unknown as HTMLElement, apiWrap.api, { initialOpenDialog: true })
    try {
      await flush()
      const dlg = doc.querySelector('dialog')!

      // Trigger replace-key in auth recovery banner -> busy label must be "Replacing key…", never "Signing in…".
      const replaceBtn = dlg.querySelector('[data-focus-id="dialog-auth-fix"]')!
      assert.equal(replaceBtn.textContent, 'Replace key')
      replaceBtn.click()
      await flush(2)
      const busyReplaceBtn = dlg.querySelector('[data-focus-id="dialog-auth-fix"]')!
      assert.equal(busyReplaceBtn.textContent, 'Replacing key…')
      assert.equal(busyReplaceBtn.textContent.includes('Signing in'), false)
      assert.equal(busyReplaceBtn.disabled, true)
      resolveFix!()
      await flush()

      // Trigger restart-listener in health row -> busy label must be "Restarting listener…", never "Signing in…".
      const restartBtn = dlg.querySelector('[data-focus-id="dialog-fix-loop"]')!
      assert.equal(restartBtn.textContent, 'Restart listener')
      restartBtn.click()
      await flush(2)
      const busyRestartBtn = dlg.querySelector('[data-focus-id="dialog-fix-loop"]')!
      assert.equal(busyRestartBtn.textContent, 'Restarting listener…')
      assert.equal(busyRestartBtn.textContent.includes('Signing in'), false)
      assert.equal(busyRestartBtn.disabled, true)
      resolveFix!()
      await flush()
    } finally {
      handle.dispose()
    }
  } finally {
    restore()
  }
})

test('GCP-18: consolePending keeps Console checklist visible in workspace & dialog, verifies setup, and locks Live switch', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    const base = getScenarioSnapshot('connected-paused')
    const pendingSnap: ConnectorUiSnapshot = {
      ...base,
      connection: {
        ...base.connection!,
        consolePending: true,
        consoleUrl: 'https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat',
        consoleItems: [
          { label: 'App name', value: '@Orca Helper' },
          { label: 'Pub/Sub topic', value: 'projects/example-gchat-project/topics/orca-gchat-spike' }
        ]
      }
    }
    const apiWrap = makeMockFrameApi(pendingSnap, {
      'ui.verifyConsoleSetup': () => ({
        ...pendingSnap,
        connection: { ...pendingSnap.connection!, consolePending: false }
      })
    })
    const handle = mountPanel(doc.body as unknown as HTMLElement, apiWrap.api)
    try {
      await flush()
      // Live switch is disabled with inline explanation.
      const sw = doc.querySelector('[data-focus-id="top-listener-switch"]')!
      assert.equal(sw.disabled, true)
      assert.ok(doc.querySelector('[data-console-lock-note]')!.textContent.includes('Console setup is verified'))

      // Workspace shows checklist, Open Console, and Verify setup.
      const card = doc.querySelector('[data-console-pending]')!
      assert.ok(card.textContent.includes('projects/example-gchat-project/topics/orca-gchat-spike'))
      doc.querySelector('[data-focus-id="workspace-open-console"]')!.click()
      await flush()
      assert.equal(
        apiWrap.openedUrls[0],
        'https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat'
      )

      // Connection dialog also shows Console handoff checklist.
      doc.querySelector('[data-gear-trigger]')!.click()
      assert.ok(doc.querySelector('dialog [data-console-pending]'))
      doc.querySelector('[data-focus-id="dialog-verify-console"]')!.click()
      await flush()
      assert.ok(apiWrap.calls.some((c) => c.name === 'ui.verifyConsoleSetup'))
      assert.equal(doc.querySelector('[data-console-pending]'), null)
      assert.equal(doc.querySelector('[data-focus-id="top-listener-switch"]')!.disabled, false)
    } finally {
      handle.dispose()
    }
  } finally {
    restore()
  }
})

test('GCP-13: credentialMissing renders create-key, key-file, and keyless recovery paths and pairing.error is always visible', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    const base = getScenarioSnapshot('connected-paused')
    const missingCredSnap: ConnectorUiSnapshot = {
      ...base,
      connection: { ...base.connection!, credentialMissing: true }
    }
    const apiWrap = makeMockFrameApi(missingCredSnap)
    const handle = mountPanel(doc.body as unknown as HTMLElement, apiWrap.api)
    try {
      await flush()
      assert.ok(doc.querySelector('[data-credential-recovery]'))

      // 1. Create key
      doc.querySelector('[data-focus-id="workspace-cred-create-key"]')!.click()
      await flush()
      assert.deepEqual(
        apiWrap.calls.find((c) => c.name === 'ui.supplyCredential')?.input,
        { mode: 'create-key' }
      )

      // 2. Use keyless
      doc.querySelector('[data-focus-id="workspace-cred-keyless"]')!.click()
      await flush()
      assert.deepEqual(
        apiWrap.calls.filter((c) => c.name === 'ui.supplyCredential')[1]?.input,
        { mode: 'keyless' }
      )

      // 3. Choose key file (disabled until path entered)
      const submitBtn = doc.querySelector('[data-focus-id="workspace-cred-keyfile-submit"]')!
      assert.equal(submitBtn.disabled, true)
      const inp = doc.querySelector('[data-focus-id="workspace-cred-keyfile-input"]')!
      inp.value = '/tmp/example-sa-key.json'
      inp.dispatchEvent(new FakeEvent('input'))
      assert.equal(submitBtn.disabled, false)
      submitBtn.click()
      await flush()
      assert.deepEqual(
        apiWrap.calls.filter((c) => c.name === 'ui.supplyCredential')[2]?.input,
        { mode: 'key-file', keyFilePath: '/tmp/example-sa-key.json' }
      )

      // Also present inside Connection dialog.
      doc.querySelector('[data-gear-trigger]')!.click()
      assert.ok(doc.querySelector('dialog [data-credential-recovery]'))
    } finally {
      handle.dispose()
    }

    // pairing.error visible both when status === 'listening' and when status === 'failed'.
    const pairListenErr = getScenarioSnapshot('setup-pairing')
    pairListenErr.pairing = {
      ...pairListenErr.pairing!,
      status: 'listening',
      error: 'Listener failed to start: missing service account key'
    }
    const p1Api = makeMockFrameApi(pairListenErr)
    const p1Handle = mountPanel(doc.body as unknown as HTMLElement, p1Api.api)
    try {
      await flush()
      assert.ok(
        doc.querySelector('[data-pairing-error]')!.textContent.includes('Listener failed to start: missing service account key')
      )
    } finally {
      p1Handle.dispose()
    }

    const pairFail = getScenarioSnapshot('setup-pairing')
    pairFail.pairing = { ...pairFail.pairing!, status: 'failed', error: 'DM check failed with HTTP 401' }
    const p2Api = makeMockFrameApi(pairFail)
    const p2Handle = mountPanel(doc.body as unknown as HTMLElement, p2Api.api)
    try {
      await flush()
      assert.ok(doc.querySelector('[data-pairing-error]')!.textContent.includes('DM check failed with HTTP 401'))
    } finally {
      p2Handle.dispose()
    }
  } finally {
    restore()
  }
})

test('GCP-06, GCP-30, GCP-31, GCP-42, GCP-46: multi-account chooser, projectsTruncated, projectsError, Check again, Workspace note, permissions wording', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    const snap: ConnectorUiSnapshot = {
      ...getScenarioSnapshot('setup-step1'),
      gcloudAccounts: ['alex@example.com', 'ops@example.com'],
      projectsTruncated: true,
      projectsError: 'Partial project list: resource manager returned 503',
      preflight: {
        state: 'missing-iam',
        projectId: 'example-gchat-project',
        authMode: 'sa-key',
        missingPermissions: ['pubsub.topics.setIamPolicy', 'serviceusage.services.use'],
        workspaceNote: 'Google Chat apps require a Google Workspace Business or Enterprise account.',
        summary: 'Missing 2 required permission(s)'
      }
    }
    const apiWrap = makeMockFrameApi(snap)
    const handle = mountPanel(doc.body as unknown as HTMLElement, apiWrap.api)
    try {
      await flush()
      // Truncation hint, projectsError, Workspace note, and "permissions" (not "roles").
      assert.ok(doc.querySelector('[data-projects-truncated]')!.textContent.includes('first 200 projects'))
      assert.ok(doc.querySelector('[data-projects-error]')!.textContent.includes('503'))
      assert.ok(doc.querySelector('[data-workspace-note]')!.textContent.includes('Google Workspace Business or Enterprise'))
      assert.ok(doc.body.textContent.includes('grant these permissions'))
      assert.equal(doc.body.textContent.includes('grant these roles'), false)

      // Check again button on missing-iam invokes ui.selectProject with 60_000 timeout.
      doc.querySelector('[data-focus-id="setup-preflight-recheck"]')!.click()
      await flush()
      const checkCall = apiWrap.calls.find((c) => c.name === 'ui.selectProject')
      assert.deepEqual(checkCall?.input, { projectId: 'example-gchat-project' })
      assert.equal(checkCall?.options?.timeoutMs, 60_000)

      // Also verify Check again appears on preflight state === 'error'.
      apiWrap.emitPlugin('ui.updated', {
        ...snap,
        preflight: {
          state: 'error',
          projectId: 'example-gchat-project',
          authMode: 'sa-key',
          summary: 'Could not check existing Chat app',
          detail: 'HTTP 503 Service Unavailable'
        }
      })
      assert.ok(doc.querySelector('[data-focus-id="setup-preflight-recheck"]'))

      // Multi-account Switch opens chooser -> select existing account or new account.
      doc.querySelector('[data-focus-id="setup-switch-account"]')!.click()
      assert.ok(doc.querySelector('[data-account-chooser]'))
      doc.querySelector('[data-account-option="ops@example.com"]')!.click()
      await flush()
      const pickAcctCall = apiWrap.calls.find((c) => c.name === 'ui.gcloudSignIn')
      assert.deepEqual(pickAcctCall?.input, { account: 'ops@example.com' })
      assert.equal(pickAcctCall?.options?.timeoutMs, 310_000)

      // Reopen chooser and pick Sign in with new account -> calls ui.gcloudSignIn with undefined input.
      doc.querySelector('[data-focus-id="setup-switch-account"]')!.click()
      doc.querySelector('[data-focus-id="setup-signin-new-account"]')!.click()
      await flush()
      const newAcctCall = apiWrap.calls.filter((c) => c.name === 'ui.gcloudSignIn')[1]
      assert.equal(newAcctCall?.input, undefined)
      assert.equal(newAcctCall?.options?.timeoutMs, 310_000)
    } finally {
      handle.dispose()
    }
  } finally {
    restore()
  }
})

test('GCP-16, GCP-36, GCP-40: Export one-listener warning and Disconnect keyId, revokeKey checkbox, and GCP resource note', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    const base = getScenarioSnapshot('connected')
    const snap: ConnectorUiSnapshot = {
      ...base,
      connection: {
        ...base.connection!,
        keyId: '1234567890abcdef1234567890abcdef12345678',
        keyOwnedByPlugin: true
      }
    }
    const apiWrap = makeMockFrameApi(snap)
    const handle = mountPanel(doc.body as unknown as HTMLElement, apiWrap.api, { initialOpenDialog: true })
    try {
      await flush()
      const dlg = doc.querySelector('dialog')!

      // GCP-36: one-listener-only warning next to Export profile.
      assert.ok(dlg.querySelector('[data-export-warning]')!.textContent.includes('Only one host can pull'))

      // GCP-16 & GCP-40: Disconnect shows keyId, revokeKey checkbox, and remaining GCP resources note.
      dlg.querySelector('[data-disconnect-trigger]')!.click()
      assert.equal(
        dlg.querySelector('[data-disconnect-key-id]')?.textContent,
        '1234567890abcdef1234567890abcdef12345678'
      )
      assert.ok(dlg.querySelector('[data-disconnect-gcp-note]')!.textContent.includes('remain until removed in Google Cloud'))
      const revokeCb = dlg.querySelector('[data-disconnect-revoke-cb]')!
      assert.equal(revokeCb.checked, false)
      revokeCb.checked = true
      revokeCb.dispatchEvent(new FakeEvent('change'))

      dlg.querySelector('[data-focus-id="dialog-disconnect-confirm"]')!.click()
      await flush()
      const discCall = apiWrap.calls.find((c) => c.name === 'ui.disconnect')
      assert.deepEqual(discCall?.input, { revokeKey: true })
    } finally {
      handle.dispose()
    }
  } finally {
    restore()
  }
})

test('GCP-03, GCP-12: failed Step 2 provisioning job and himmes coexist show Sign in again when signed-out or expired', async () => {
  const { doc, restore } = setupFakeDom()
  try {
    // 1. Step 2 failed provisioning with signed-out preflight -> primary Sign in again calling ui.gcloudSignIn (310_000).
    const provSnap = getScenarioSnapshot('setup-provisioning')
    const failedExpiredSnap: ConnectorUiSnapshot = {
      ...provSnap,
      preflight: { ...provSnap.preflight, state: 'signed-out' },
      provisionJob: {
        ...provSnap.provisionJob!,
        status: 'failed',
        error: 'Google Cloud session expired. Sign in again to continue.'
      }
    }
    const pApi = makeMockFrameApi(failedExpiredSnap)
    const pHandle = mountPanel(doc.body as unknown as HTMLElement, pApi.api)
    try {
      await flush()
      const signInBtn = doc.querySelector('[data-focus-id="prov-signin-btn"]')!
      assert.ok(signInBtn.classList.contains('og-btn-primary'))
      assert.ok(signInBtn.textContent.includes('Sign in again'))
      signInBtn.click()
      await flush()
      const call = pApi.calls.find((c) => c.name === 'ui.gcloudSignIn')
      assert.equal(call?.options?.timeoutMs, 310_000)
    } finally {
      pHandle.dispose()
    }

    // 2. himmes coexist with existing account but preflight.state === 'signed-out' -> shows Sign in again & disables Create & resume.
    const hmExpiredSnap: ConnectorUiSnapshot = {
      ...getScenarioSnapshot('import-himmes-paused'),
      gcloudSignedInAccount: 'alex@example.com',
      preflight: {
        state: 'signed-out',
        authMode: 'sa-key',
        summary: 'Google Cloud session expired.'
      }
    }
    const hApi = makeMockFrameApi(hmExpiredSnap)
    const hHandle = mountPanel(doc.body as unknown as HTMLElement, hApi.api, { initialOpenDialog: true })
    try {
      await flush()
      const dlg = doc.querySelector('dialog')!
      const signInBtn = dlg.querySelector('[data-focus-id="himmes-signin-btn"]')!
      assert.ok(signInBtn.textContent.includes('Sign in again'))
      const resumeBtn = dlg.querySelector('[data-focus-id="himmes-resume"]')!
      assert.equal(resumeBtn.disabled, true)
      signInBtn.click()
      await flush()
      const call = hApi.calls.find((c) => c.name === 'ui.gcloudSignIn')
      assert.equal(call?.options?.timeoutMs, 310_000)
    } finally {
      hHandle.dispose()
    }
  } finally {
    restore()
  }
})
