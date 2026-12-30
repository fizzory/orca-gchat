// Pure bot-partitioned view-model, filtering, formatting, and pauseable undo controller for the HTML panel.
// Browser-safe: zero Node built-in imports.
import type {
  AllowedUser,
  BotAvatar,
  BotOption,
  ConnectorUiSnapshot,
  RouteRecord,
  ThreadSummary
} from './protocol'

const INITIALS_PALETTE = [
  '#334155',
  '#1e40af',
  '#0f766e',
  '#6d28d9',
  '#9d174d',
  '#b45309',
  '#15803d',
  '#4338ca'
] as const

export function fallbackInitialsAvatar(botId: string, botName: string): BotAvatar {
  const input = botId || botName
  let h = 2166136261 >>> 0
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  const words = botName.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  let initials: string
  if (words.length >= 2) {
    initials = `${Array.from(words[0])[0] ?? ''}${Array.from(words[1])[0] ?? ''}`.toUpperCase()
  } else if (words.length === 1) {
    initials = Array.from(words[0]).slice(0, 2).join('').toUpperCase()
  } else {
    initials = Array.from(botId.replace(/[^\p{L}\p{N}]/gu, '')).slice(0, 2).join('').toUpperCase() || 'BT'
  }
  return {
    kind: 'initials',
    initials,
    backgroundColor: INITIALS_PALETTE[(h >>> 0) % INITIALS_PALETTE.length]
  }
}

export type AllowedUserOccurrence = {
  routeId: string
  index: number
}

export type ScopedAllowedUser = {
  routeId: string
  index: number
  occurrences: AllowedUserOccurrence[]
  routeLabels: string[]
  user: AllowedUser
  key: string
}

export type BotSection = {
  bot: BotOption
  synthesized: boolean
  routes: RouteRecord[]
  allowedUsers: ScopedAllowedUser[]
  threads: ThreadSummary[]
  spaceRoutes: RouteRecord[]
  routeCount: number
  threadCount: number
  hasOfflineRoute: boolean
}

export function buildBotSections(snap: ConnectorUiSnapshot): BotSection[] {
  const entries = new Map<string, { bot: BotOption; synthesized: boolean; order: number }>()
  let order = 0
  for (const bot of snap.bots) {
    if (!entries.has(bot.id)) {
      entries.set(bot.id, {
        bot: bot.avatar ? bot : { ...bot, avatar: fallbackInitialsAvatar(bot.id, bot.name) },
        synthesized: false,
        order: order++
      })
    }
  }
  // Synthesize offline entries for any routes whose bot is absent from discovery so routes are never orphaned.
  for (const route of snap.routes) {
    if (!entries.has(route.botId)) {
      const displayName = route.botName || route.botId
      entries.set(route.botId, {
        bot: {
          id: route.botId,
          name: displayName,
          environment: route.environment,
          hostLabel: route.hostLabel || 'Offline host',
          online: false,
          avatar: fallbackInitialsAvatar(route.botId, displayName)
        },
        synthesized: true,
        order: order++
      })
    }
  }

  // Only match legacy threads lacking botId by name when that display name is unique.
  const nameCounts = new Map<string, number>()
  const nameToId = new Map<string, string>()
  for (const [id, entry] of entries) {
    const name = entry.bot.name
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
    nameToId.set(name, id)
  }

  const routesByBot = new Map<string, RouteRecord[]>()
  for (const route of snap.routes) {
    const list = routesByBot.get(route.botId)
    if (list) list.push(route)
    else routesByBot.set(route.botId, [route])
  }

  const threadsByBot = new Map<string, ThreadSummary[]>()
  for (const thread of snap.threads) {
    const botId =
      thread.botId && entries.has(thread.botId)
        ? thread.botId
        : !thread.botId && nameCounts.get(thread.botName) === 1
          ? nameToId.get(thread.botName)
          : undefined
    if (!botId) continue
    const list = threadsByBot.get(botId)
    if (list) list.push(thread)
    else threadsByBot.set(botId, [thread])
  }

  const sections = [...entries.values()].map(({ bot, synthesized, order: idx }) => {
    const routes = routesByBot.get(bot.id) ?? []
    const seenUsers = new Map<string, ScopedAllowedUser>()
    for (const route of routes) {
      route.allowedUsers.forEach((user, index) => {
        const existing = seenUsers.get(user.id)
        if (existing) {
          existing.occurrences.push({ routeId: route.id, index })
          if (!existing.routeLabels.includes(route.spaceLabel)) {
            existing.routeLabels.push(route.spaceLabel)
          }
          if (user.isOwner && !existing.user.isOwner) {
            existing.user = { ...existing.user, isOwner: true }
          }
          return
        }
        seenUsers.set(user.id, {
          routeId: route.id,
          index,
          occurrences: [{ routeId: route.id, index }],
          routeLabels: [route.spaceLabel],
          user,
          key: `${bot.id}:${user.id}`
        })
      })
    }
    const allowedUsers = [...seenUsers.values()].sort((a, b) => {
      const ao = a.user.isOwner ? 0 : 1
      const bo = b.user.isOwner ? 0 : 1
      return ao - bo
    })
    const threads = [...(threadsByBot.get(bot.id) ?? [])].sort((a, b) => b.updatedAt - a.updatedAt)
    const spaceRoutes = routes.filter((r) => r.mode === 'space')
    const hasOfflineRoute = !bot.online || routes.some((r) => !r.hostOnline)
    return {
      order: idx,
      section: {
        bot,
        synthesized,
        routes,
        allowedUsers,
        threads,
        spaceRoutes,
        routeCount: routes.length,
        threadCount: threads.length,
        hasOfflineRoute
      } satisfies BotSection
    }
  })

  // Order paired bots ahead of unpaired bots while preserving discovery order inside each group.
  sections.sort((a, b) => {
    const ap = a.section.routeCount > 0 ? 0 : 1
    const bp = b.section.routeCount > 0 ? 0 : 1
    if (ap !== bp) return ap - bp
    return a.order - b.order
  })

  return sections.map((s) => s.section)
}

export function resolveFocusedBotId(
  sections: readonly BotSection[],
  preferredBotId: string | null | undefined,
  snapSelectedBotId: string | null | undefined
): string | null {
  if (preferredBotId && sections.some((s) => s.bot.id === preferredBotId)) {
    return preferredBotId
  }
  if (snapSelectedBotId && sections.some((s) => s.bot.id === snapSelectedBotId)) {
    return snapSelectedBotId
  }
  return sections[0]?.bot.id ?? null
}

export function filterBotThreads(threads: readonly ThreadSummary[], query: string): ThreadSummary[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...threads]
  return threads.filter(
    (t) =>
      t.title.toLowerCase().includes(needle) ||
      t.routeLabel.toLowerCase().includes(needle)
  )
}

export function shouldCollapseHowToAsk(totalTurnsCompleted: number): boolean {
  return totalTurnsCompleted >= 5
}

export function formatRelativeTime(atMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - atMs) / 1000))
  if (diffSec < 10) return 'just now'
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  return `${diffDay}d ago`
}

export function formatCountdown(expiresAt: number, nowMs: number): string {
  const rawSec = Math.max(0, Math.round((expiresAt - nowMs) / 1000))
  const min = Math.floor(rawSec / 60)
  const sec = String(rawSec % 60).padStart(2, '0')
  return `${min}:${sec}`
}

export function hasConnectionAttention(snap: ConnectorUiSnapshot): 'error' | 'warn' | null {
  if (
    snap.status === 'error' ||
    snap.connection?.credentialMissing ||
    snap.health?.items.some((i) => i.status === 'fail')
  ) {
    return 'error'
  }
  if (
    snap.connection?.consolePending ||
    snap.health?.items.some((i) => i.status === 'warn') ||
    snap.importState?.source === 'himmes'
  ) {
    return 'warn'
  }
  return null
}

export function isHimmesListenerLocked(snap: ConnectorUiSnapshot): boolean {
  return snap.importState?.source === 'himmes' && snap.status === 'paused'
}

export function isConsolePendingLocked(snap: ConnectorUiSnapshot): boolean {
  return Boolean(snap.connection?.consolePending)
}

export function formatBotCounts(routeCount: number, threadCount: number): string {
  const chatWord = routeCount === 1 ? 'chat' : 'chats'
  const threadWord = threadCount === 1 ? 'thread' : 'threads'
  return `${routeCount}\u00a0${chatWord} · ${threadCount}\u00a0${threadWord}`
}

export function getBotMetaStatus(section: BotSection): string {
  if (section.hasOfflineRoute) return 'Offline'
  if (section.bot.paused) return 'Paused'
  return 'Online'
}

export function getBotMetaSummary(section: BotSection): string {
  return `${section.bot.hostLabel} · ${getBotMetaStatus(section)} · ${formatBotCounts(section.routeCount, section.threadCount)}`
}

export type UndoTimerHandle = unknown

export type UndoControllerOptions<T> = {
  graceMs: number
  onCommit: (key: string, payload: T) => void
  setTimer?: (fn: () => void, ms: number) => UndoTimerHandle
  clearTimer?: (handle: UndoTimerHandle) => void
  now?: () => number
}

type UndoEntry<T> = {
  payload: T
  remainingMs: number
  startedAt: number
  paused: boolean
  timer: UndoTimerHandle | null
}

export type UndoController<T> = {
  schedule: (key: string, payload: T) => void
  pause: (key: string) => void
  resume: (key: string) => void
  undo: (key: string) => T | undefined
  has: (key: string) => boolean
  get: (key: string) => T | undefined
  isPaused: (key: string) => boolean
  remainingMs: (key: string) => number
  remainingFraction: (key: string) => number
  keys: () => string[]
  clearAll: () => void
}

export function createUndoController<T>(options: UndoControllerOptions<T>): UndoController<T> {
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const now = options.now ?? (() => Date.now())
  const items = new Map<string, UndoEntry<T>>()

  const arm = (key: string, entry: UndoEntry<T>, delayMs: number): void => {
    if (entry.timer !== null) clearTimer(entry.timer)
    entry.startedAt = now()
    entry.remainingMs = Math.max(0, delayMs)
    entry.paused = false
    entry.timer = setTimer(() => {
      const current = items.get(key)
      if (!current || current !== entry) return
      items.delete(key)
      options.onCommit(key, entry.payload)
    }, entry.remainingMs)
  }

  return {
    schedule(key, payload) {
      const existing = items.get(key)
      if (existing && existing.timer !== null) clearTimer(existing.timer)
      const entry: UndoEntry<T> = {
        payload,
        remainingMs: options.graceMs,
        startedAt: now(),
        paused: false,
        timer: null
      }
      items.set(key, entry)
      arm(key, entry, options.graceMs)
    },
    pause(key) {
      const entry = items.get(key)
      if (!entry || entry.paused) return
      if (entry.timer !== null) {
        clearTimer(entry.timer)
        entry.timer = null
      }
      const elapsed = Math.max(0, now() - entry.startedAt)
      entry.remainingMs = Math.max(0, entry.remainingMs - elapsed)
      entry.paused = true
    },
    resume(key) {
      const entry = items.get(key)
      if (!entry || !entry.paused) return
      arm(key, entry, entry.remainingMs)
    },
    undo(key) {
      const entry = items.get(key)
      if (!entry) return undefined
      if (entry.timer !== null) clearTimer(entry.timer)
      items.delete(key)
      return entry.payload
    },
    has(key) {
      return items.has(key)
    },
    get(key) {
      return items.get(key)?.payload
    },
    isPaused(key) {
      return items.get(key)?.paused ?? false
    },
    remainingMs(key) {
      const entry = items.get(key)
      if (!entry) return 0
      if (entry.paused) return entry.remainingMs
      return Math.max(0, entry.remainingMs - Math.max(0, now() - entry.startedAt))
    },
    remainingFraction(key) {
      if (options.graceMs <= 0) return 0
      const entry = items.get(key)
      if (!entry) return 0
      const rem = entry.paused
        ? entry.remainingMs
        : Math.max(0, entry.remainingMs - Math.max(0, now() - entry.startedAt))
      return Math.min(1, Math.max(0, rem / options.graceMs))
    },
    keys() {
      return [...items.keys()]
    },
    clearAll() {
      for (const entry of items.values()) {
        if (entry.timer !== null) clearTimer(entry.timer)
      }
      items.clear()
    }
  }
}
