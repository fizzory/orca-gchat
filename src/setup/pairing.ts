// Single-use unambiguous challenge-code pairing with local destination confirmation and verified app reply.
import { randomBytes } from 'node:crypto'
import type { NormalizedMessageEvent } from '../gchat/events'
import type { TransportAdapter } from '../gchat/transport'
import type { PairingCandidate, PairingState } from '../protocol'

const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789' // excludes 0/O/1/I/L
const PAIRING_TTL_MS = 90_000
const BACKLOG_SKEW_MS = 10_000

export function generatePairingCode(): string {
  const bytes = randomBytes(4)
  let suffix = ''
  for (let i = 0; i < 4; i++) {
    suffix += PAIRING_ALPHABET[bytes[i] % PAIRING_ALPHABET.length]
  }
  return `ORCA-${suffix}`
}

export type PairingSession = {
  state: PairingState
  issuedAtMs: number
  connectionId: string
}

export type PairingManagerDeps = {
  getTransport: () => Promise<TransportAdapter>
  onUpdate: (state: PairingState | null) => void
  now?: () => number
}

export class PairingManager {
  private readonly deps: PairingManagerDeps
  private readonly now: () => number
  private session: PairingSession | null = null
  private consumedCodes = new Set<string>()

  constructor(deps: PairingManagerDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
  }

  getState(): PairingState | null {
    if (!this.session) return null
    if (
      this.session.state.status === 'listening' &&
      this.now() > this.session.state.expiresAt
    ) {
      this.session.state = {
        ...this.session.state,
        status: 'expired',
        showTroubleshoot: true
      }
    }
    return { ...this.session.state }
  }

  isActive(): boolean {
    if (!this.session) return false
    return (
      this.session.state.status === 'listening' &&
      this.now() <= this.session.state.expiresAt
    )
  }

  start(params: {
    connectionId: string
    mode: 'dm' | 'space'
    targetBotId: string
    intent?: 'pair' | 'add-person'
    targetRouteId?: string
    targetSpaceName?: string
    targetSpaceLabel?: string
  }): PairingState {
    const now = this.now()
    let code = generatePairingCode()
    for (let i = 0; i < 5 && this.consumedCodes.has(code); i++) {
      code = generatePairingCode()
    }
    const state: PairingState = {
      jobId: `pair-${randomBytes(4).toString('hex')}`,
      mode: params.mode,
      targetBotId: params.targetBotId,
      ...(params.intent ? { intent: params.intent } : {}),
      ...(params.targetRouteId ? { targetRouteId: params.targetRouteId } : {}),
      ...(params.targetSpaceName ? { targetSpaceName: params.targetSpaceName } : {}),
      ...(params.targetSpaceLabel ? { targetSpaceLabel: params.targetSpaceLabel } : {}),
      code,
      status: 'listening',
      expiresAt: now + PAIRING_TTL_MS,
      showTroubleshoot: false,
      candidate: null
    }
    this.session = {
      state,
      issuedAtMs: now,
      connectionId: params.connectionId
    }
    this.deps.onUpdate({ ...state })
    return { ...state }
  }

  cancel(): void {
    this.session = null
    this.deps.onUpdate(null)
  }

  /** Attempts to consume a fresh matching human message. Never logs the raw pairing code. */
  async tryMatch(
    event: NormalizedMessageEvent,
    publishTimeMs: number | null
  ): Promise<boolean> {
    if (!this.session || this.session.state.status !== 'listening') return false
    const now = this.now()
    if (now > this.session.state.expiresAt) {
      this.session.state = {
        ...this.session.state,
        status: 'expired',
        showTroubleshoot: true
      }
      this.deps.onUpdate({ ...this.session.state })
      return false
    }

    // Reject quoted messages and pre-issued backlog retries.
    if (event.hasQuotedMessage) return false
    const eventTime = event.createTimeMs ?? publishTimeMs
    if (eventTime !== null && eventTime < this.session.issuedAtMs - BACKLOG_SKEW_MS) {
      return false
    }

    const expectedCode = this.session.state.code
    const rawCandidate =
      this.session.state.mode === 'space'
        ? (event.argumentText || event.text).trim()
        : event.text.trim()
    if (rawCandidate.toUpperCase() !== expectedCode.toUpperCase()) {
      return false
    }
    if (this.consumedCodes.has(expectedCode)) {
      return false
    }

    if (this.session.state.mode === 'space') {
      if (event.spaceType !== 'SPACE' || !event.hasBotMention) return false
    } else {
      if (event.spaceType !== 'DIRECT_MESSAGE') return false
      // Verify private singleUserBotDm when omitted from the event payload.
      let verifiedDm = event.singleUserBotDm === true
      if (event.singleUserBotDm === null) {
        try {
          const transport = await this.deps.getTransport()
          const space = await transport.getSpace(event.spaceName)
          verifiedDm = space.spaceType === 'DIRECT_MESSAGE' && space.singleUserBotDm
          if (!verifiedDm) {
            const dm = await transport.findDirectMessage(event.senderId)
            verifiedDm = Boolean(dm && dm.name === event.spaceName && dm.singleUserBotDm)
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          this.session.state = {
            ...this.session.state,
            showTroubleshoot: true,
            error: `Could not verify direct message with Google Chat: ${msg}`
          }
          this.deps.onUpdate({ ...this.session.state })
          throw err
        }
      }
      if (!verifiedDm) return false
    }

    // Consume single-use code atomically and await local destination confirmation.
    this.consumedCodes.add(expectedCode)
    const candidate: PairingCandidate = {
      senderId: event.senderId,
      senderName: event.senderName,
      senderEmail: event.senderEmail,
      spaceName: event.spaceName,
      spaceLabel:
        event.spaceType === 'DIRECT_MESSAGE'
          ? 'Direct message'
          : event.spaceDisplayName || event.spaceName,
      spaceType: event.spaceType === 'DIRECT_MESSAGE' ? 'DIRECT_MESSAGE' : 'SPACE',
      ...(event.spaceType === 'DIRECT_MESSAGE' ? { singleUserBotDm: true } : {})
    }
    this.session.state = {
      ...this.session.state,
      status: 'confirming',
      candidate,
      showTroubleshoot: false,
      error: undefined
    }
    this.deps.onUpdate({ ...this.session.state })
    return true
  }

  /** Rejects (issuing a fresh code) or approves (sending verified HTTP 200 app reply first). */
  async confirm(
    approve: boolean,
    appDisplayName: string
  ): Promise<
    | { ok: false; restarted: PairingState | null; error?: string }
    | {
        ok: true
        candidate: PairingCandidate
        targetBotId: string
        intent?: 'pair' | 'add-person'
        targetRouteId?: string
        targetSpaceName?: string
      }
  > {
    if (!this.session) {
      return { ok: false, restarted: null, error: 'No active pairing session.' }
    }
    if (!approve || !this.session.state.candidate) {
      const restarted = this.start({
        connectionId: this.session.connectionId,
        mode: this.session.state.mode,
        targetBotId: this.session.state.targetBotId,
        intent: this.session.state.intent,
        targetRouteId: this.session.state.targetRouteId,
        targetSpaceName: this.session.state.targetSpaceName,
        targetSpaceLabel: this.session.state.targetSpaceLabel
      })
      return { ok: false, restarted }
    }

    const candidate = this.session.state.candidate
    const targetBotId = this.session.state.targetBotId
    const intent = this.session.state.intent
    const targetRouteId = this.session.state.targetRouteId
    const targetSpaceName = this.session.state.targetSpaceName
    this.session.state = { ...this.session.state, status: 'sending-reply' }
    this.deps.onUpdate({ ...this.session.state })

    try {
      const transport = await this.deps.getTransport()
      await transport.createMessage(
        candidate.spaceName,
        {
          text:
            candidate.spaceType === 'DIRECT_MESSAGE'
              ? `Connected! Send a message here anytime. Use /new (or "new chat") to start fresh.`
              : `Connected! Mention ${appDisplayName} in any thread here to talk to your Orca bot.`
        },
        {
          requestId: `pair-ack-${this.session.state.jobId}`,
          priority: 'high'
        }
      )
      this.session = null
      this.deps.onUpdate(null)
      return {
        ok: true,
        candidate,
        targetBotId,
        ...(intent ? { intent } : {}),
        ...(targetRouteId ? { targetRouteId } : {}),
        ...(targetSpaceName ? { targetSpaceName } : {})
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.session.state = {
        ...this.session.state,
        status: 'confirming',
        error: `Verified reply failed: ${msg}`
      }
      this.deps.onUpdate({ ...this.session.state })
      return { ok: false, restarted: { ...this.session.state }, error: msg }
    }
  }
}
