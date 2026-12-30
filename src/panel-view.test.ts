// Unit tests for the pure bot-partitioned panel view-model and pauseable undo controller.
import { assert, test } from 'orca/testing'
import {
  buildBotSections,
  createUndoController,
  filterBotThreads,
  formatBotCounts,
  formatCountdown,
  formatRelativeTime,
  getBotMetaStatus,
  hasConnectionAttention,
  isConsolePendingLocked,
  isHimmesListenerLocked,
  resolveFocusedBotId,
  shouldCollapseHowToAsk
} from './panel-view'
import { getScenarioSnapshot } from './scenarios'

test('buildBotSections orders paired bots before unpaired bots and isolates routes, users, and threads', () => {
  const snap = getScenarioSnapshot('connected')
  // Put unpaired Docs Bot first in discovery order to prove paired-first ordering.
  const docs = snap.bots.find((b) => b.id === 'bot-docs')!
  const helper = snap.bots.find((b) => b.id === 'bot-helper')!
  const ops = snap.bots.find((b) => b.id === 'bot-ops')!
  snap.bots = [docs, helper, ops]

  const sections = buildBotSections(snap)
  assert.deepEqual(
    sections.map((s) => s.bot.id),
    ['bot-helper', 'bot-ops', 'bot-docs']
  )

  const helperSec = sections[0]
  assert.equal(helperSec.routeCount, 1)
  assert.equal(helperSec.threadCount, 1)
  assert.equal(helperSec.allowedUsers.length, 1)
  assert.equal(helperSec.allowedUsers[0].user.isOwner, true)
  assert.equal(helperSec.threads[0].id, 'thr-2')
  assert.equal(helperSec.synthesized, false)
  assert.equal(getBotMetaStatus(helperSec), 'Online')
  assert.equal(formatBotCounts(helperSec.routeCount, helperSec.threadCount), '1\u00a0chat · 1\u00a0thread')

  const opsSec = sections[1]
  assert.equal(opsSec.routeCount, 1)
  assert.equal(opsSec.threadCount, 2)
  assert.equal(opsSec.allowedUsers.length, 2)
  assert.equal(opsSec.allowedUsers[0].user.isOwner, true)
  assert.equal(opsSec.allowedUsers[1].user.name, 'Sam Patel')
  assert.deepEqual(
    opsSec.threads.map((t) => t.id),
    ['thr-1', 'thr-3']
  )

  const docsSec = sections[2]
  assert.equal(docsSec.routeCount, 0)
  assert.equal(docsSec.threadCount, 0)
  assert.equal(docsSec.allowedUsers.length, 0)
  assert.equal(formatBotCounts(0, 0), '0\u00a0chats · 0\u00a0threads')
})

test('buildBotSections synthesizes offline entry for orphaned routes and handles duplicate names safely', () => {
  const snap = getScenarioSnapshot('connected')
  snap.bots = [
    { id: 'b-dup-1', name: 'Helper', environment: null, hostLabel: 'Local', online: true },
    { id: 'b-dup-2', name: 'Helper', environment: null, hostLabel: 'Local', online: true }
  ]
  snap.routes = [
    {
      id: 'r-orphan',
      mode: 'space',
      spaceName: 'spaces/ORPHAN',
      spaceLabel: '#orphan',
      botId: 'b-missing',
      botName: 'Ghost Bot',
      environment: 'remote-ghost',
      hostLabel: 'remote-ghost',
      hostOnline: false,
      allowedUsers: [{ id: 'users/1', name: 'Alex', email: 'alex@example.com', isOwner: true }]
    }
  ]
  snap.threads = [
    { id: 't-ambig', title: 'Ambiguous', routeLabel: 'DM', botName: 'Helper', updatedAt: 10 },
    { id: 't-orphan', title: 'Ghost thread', routeLabel: '#orphan', botId: 'b-missing', botName: 'Ghost Bot', updatedAt: 20 }
  ]

  const sections = buildBotSections(snap)
  assert.equal(sections[0].bot.id, 'b-missing')
  assert.equal(sections[0].synthesized, true)
  assert.equal(sections[0].hasOfflineRoute, true)
  assert.equal(sections[0].bot.avatar?.kind, 'initials')
  assert.equal(sections[0].threads.length, 1)
  // Ambiguous name-only thread without botId must not mis-assign to either duplicate bot.
  assert.equal(sections[1].threads.length, 0)
  assert.equal(sections[2].threads.length, 0)
})

test('buildBotSections deduplicates allowedUsers across multiple routes of the same bot and promotes isOwner', () => {
  const snap = getScenarioSnapshot('connected')
  snap.routes = [
    {
      id: 'r1',
      mode: 'space',
      spaceName: 'spaces/S1',
      spaceLabel: '#ops-1',
      botId: 'bot-ops',
      botName: 'Ops Bot',
      environment: 'remote-ops-host',
      hostLabel: 'remote-ops-host',
      hostOnline: true,
      allowedUsers: [
        { id: 'users/1', name: 'Alex', email: 'alex@example.com', isOwner: false },
        { id: 'users/2', name: 'Sam', email: 'sam@example.com', isOwner: false }
      ]
    },
    {
      id: 'r2',
      mode: 'space',
      spaceName: 'spaces/S2',
      spaceLabel: '#ops-2',
      botId: 'bot-ops',
      botName: 'Ops Bot',
      environment: 'remote-ops-host',
      hostLabel: 'remote-ops-host',
      hostOnline: true,
      allowedUsers: [
        { id: 'users/2', name: 'Sam', email: 'sam@example.com', isOwner: false },
        { id: 'users/1', name: 'Alex', email: 'alex@example.com', isOwner: true }
      ]
    }
  ]
  const ops = buildBotSections(snap).find((s) => s.bot.id === 'bot-ops')!
  assert.equal(ops.allowedUsers.length, 2)
  assert.equal(ops.allowedUsers[0].user.id, 'users/1')
  assert.equal(ops.allowedUsers[0].user.isOwner, true)
  assert.equal(ops.allowedUsers[0].occurrences.length, 2)
  assert.deepEqual(ops.allowedUsers[0].routeLabels, ['#ops-1', '#ops-2'])
  assert.equal(ops.allowedUsers[1].occurrences.length, 2)
  assert.deepEqual(ops.allowedUsers[1].routeLabels, ['#ops-1', '#ops-2'])
})

test('resolveFocusedBotId retains valid focus, falls back to snapshot selectedBotId, then first paired bot', () => {
  const sections = buildBotSections(getScenarioSnapshot('connected'))
  assert.equal(resolveFocusedBotId(sections, 'bot-ops', 'bot-helper'), 'bot-ops')
  assert.equal(resolveFocusedBotId(sections, 'bot-deleted', 'bot-docs'), 'bot-docs')
  assert.equal(resolveFocusedBotId(sections, null, 'missing'), 'bot-helper')
  assert.equal(resolveFocusedBotId([], 'bot-helper', 'bot-ops'), null)
})

test('filterBotThreads matches title and routeLabel case-insensitively within focused bot threads', () => {
  const opsThreads = buildBotSections(getScenarioSnapshot('connected')).find(
    (s) => s.bot.id === 'bot-ops'
  )!.threads
  assert.equal(filterBotThreads(opsThreads, '').length, 2)
  assert.deepEqual(
    filterBotThreads(opsThreads, '  REPLICA ').map((t) => t.id),
    ['thr-1']
  )
  assert.equal(filterBotThreads(opsThreads, '#ops-alerts').length, 2)
  assert.equal(filterBotThreads(opsThreads, 'nonexistent').length, 0)
})

test('shouldCollapseHowToAsk, formatRelativeTime, formatCountdown, attention badge, and himmes lock', () => {
  assert.equal(shouldCollapseHowToAsk(0), false)
  assert.equal(shouldCollapseHowToAsk(4), false)
  assert.equal(shouldCollapseHowToAsk(5), true)
  assert.equal(shouldCollapseHowToAsk(14), true)

  const now = 1_000_000
  assert.equal(formatRelativeTime(now - 2_000, now), 'just now')
  assert.equal(formatRelativeTime(now - 45_000, now), '45s ago')
  assert.equal(formatRelativeTime(now - 28 * 60_000, now), '28m ago')
  assert.equal(formatRelativeTime(now - 3 * 3600_000, now), '3h ago')
  assert.equal(formatRelativeTime(now - 2 * 86_400_000, now), '2d ago')

  assert.equal(formatCountdown(now + 84_000, now), '1:24')
  assert.equal(formatCountdown(now + 9_000, now), '0:09')
  assert.equal(formatCountdown(now - 5_000, now), '0:00')
  assert.equal(formatCountdown(now + 999_000, now), '16:39')

  assert.equal(hasConnectionAttention(getScenarioSnapshot('connected')), null)
  assert.equal(hasConnectionAttention(getScenarioSnapshot('connected-remote-offline')), 'warn')
  assert.equal(hasConnectionAttention(getScenarioSnapshot('connected-check-error')), 'error')
  assert.equal(hasConnectionAttention(getScenarioSnapshot('import-himmes-paused')), 'warn')

  assert.equal(isHimmesListenerLocked(getScenarioSnapshot('connected')), false)
  assert.equal(isHimmesListenerLocked(getScenarioSnapshot('import-himmes-paused')), true)

  const consolePendingSnap = getScenarioSnapshot('connected-paused')
  consolePendingSnap.connection = { ...consolePendingSnap.connection!, consolePending: true }
  assert.equal(isConsolePendingLocked(consolePendingSnap), true)
  assert.equal(isConsolePendingLocked(getScenarioSnapshot('connected')), false)
  assert.equal(hasConnectionAttention(consolePendingSnap), 'warn')

  const credMissingSnap = getScenarioSnapshot('connected-paused')
  credMissingSnap.connection = { ...credMissingSnap.connection!, credentialMissing: true }
  assert.equal(hasConnectionAttention(credMissingSnap), 'error')

  // Paused online bot shows Paused instead of Online (CODEX-24).
  const pausedSnap = getScenarioSnapshot('connected')
  pausedSnap.bots[0] = { ...pausedSnap.bots[0], paused: true }
  const pausedHelper = buildBotSections(pausedSnap).find((s) => s.bot.id === 'bot-helper')!
  assert.equal(getBotMetaStatus(pausedHelper), 'Paused')
  assert.equal(formatBotCounts(pausedHelper.routeCount, pausedHelper.threadCount), '1\u00a0chat · 1\u00a0thread')

  // Unicode initials preserved for non-Latin bot names (CODEX-39).
  const uniSnap = getScenarioSnapshot('connected')
  uniSnap.bots[0] = { id: 'b-uni', name: 'ผู้ช่วย ข้อมูล', environment: 'remote', hostLabel: 'remote', online: true, avatar: undefined }
  const uniSec = buildBotSections(uniSnap).find((s) => s.bot.id === 'b-uni')!
  assert.equal(uniSec.bot.avatar?.kind, 'initials')
  if (uniSec.bot.avatar?.kind === 'initials') {
    assert.equal(uniSec.bot.avatar.initials, 'ผข')
  }
})

test('createUndoController supports schedule, pause, resume, undo, commit, and clearAll deterministically', () => {
  let clock = 0
  let nextId = 1
  const timers = new Map<number, { fn: () => void; at: number }>()
  const committed: Array<{ key: string; payload: string }> = []

  const ctrl = createUndoController<string>({
    graceMs: 4000,
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextId++
      timers.set(id, { fn, at: clock + ms })
      return id
    },
    clearTimer: (handle) => {
      timers.delete(handle as number)
    },
    onCommit: (key, payload) => {
      committed.push({ key, payload })
    }
  })

  const advance = (ms: number) => {
    clock += ms
    for (const [id, t] of [...timers.entries()]) {
      if (t.at <= clock) {
        timers.delete(id)
        t.fn()
      }
    }
  }

  ctrl.schedule('r1', 'route-1')
  assert.equal(ctrl.has('r1'), true)
  advance(1500)
  assert.equal(ctrl.remainingMs('r1'), 2500)
  assert.equal(ctrl.remainingFraction('r1'), 0.625)

  ctrl.pause('r1')
  assert.equal(ctrl.isPaused('r1'), true)
  advance(10_000)
  assert.equal(committed.length, 0)
  assert.equal(ctrl.remainingMs('r1'), 2500)

  ctrl.resume('r1')
  assert.equal(ctrl.isPaused('r1'), false)
  advance(2499)
  assert.equal(committed.length, 0)
  advance(1)
  assert.deepEqual(committed, [{ key: 'r1', payload: 'route-1' }])
  assert.equal(ctrl.has('r1'), false)

  // Undo prevents commit.
  ctrl.schedule('r2', 'route-2')
  advance(1000)
  assert.equal(ctrl.undo('r2'), 'route-2')
  advance(5000)
  assert.equal(committed.length, 1)

  // clearAll cancels pending timers without committing.
  ctrl.schedule('r3', 'route-3')
  ctrl.clearAll()
  advance(5000)
  assert.equal(committed.length, 1)
})
