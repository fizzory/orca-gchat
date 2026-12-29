// Envelope-first allow-list normalizer for Workspace Add-on and classic Google Chat Pub/Sub events.
// Explicitly drops untrusted fields (such as configCompleteRedirectUri and authorizationEventObject).

const CANONICAL_USER_ID_RE = /^users\/[A-Za-z0-9._-]+$/
const NEW_COMMAND_ID = '1'

export type NormalizedSpaceType = 'DIRECT_MESSAGE' | 'SPACE' | 'GROUP_CHAT' | 'UNKNOWN'

export type NormalizedMessageEvent = {
  kind: 'message'
  format: 'addon' | 'classic'
  senderId: string // canonical users/<id>
  senderName: string
  senderEmail: string
  spaceName: string
  spaceDisplayName: string
  spaceType: NormalizedSpaceType
  singleUserBotDm: boolean | null
  threadName: string | null
  messageName: string
  createTimeMs: number | null
  text: string
  argumentText: string
  hasBotMention: boolean
  hasQuotedMessage: boolean
  isResetCommand: boolean
  appCommandId: string | null
}

export type NormalizedCardClickEvent = {
  kind: 'card_click'
  format: 'addon' | 'classic'
  actorId: string // canonical users/<id> (from chat.user / event.user, NOT message.sender)
  actorName: string
  actorEmail: string
  spaceName: string
  spaceType: NormalizedSpaceType
  threadName: string | null
  cardMessageName: string
  actionName: string
  parameters: Record<string, string>
  formInputs: Record<string, string[]>
  eventTimeMs: number | null
}

export type IgnoredChatEvent = {
  kind: 'ignored'
  reason:
    | 'invalid_payload'
    | 'bot_sender'
    | 'missing_actor'
    | 'invalid_actor_id'
    | 'missing_space'
    | 'contradictory_space'
    | 'unsupported_event'
}

export type NormalizedChatEvent = NormalizedMessageEvent | NormalizedCardClickEvent

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function parseIsoTimeMs(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function parseSpaceType(value: unknown): NormalizedSpaceType {
  if (value === 'DIRECT_MESSAGE' || value === 'DM') return 'DIRECT_MESSAGE'
  if (value === 'SPACE' || value === 'ROOM') return 'SPACE'
  if (value === 'GROUP_CHAT') return 'GROUP_CHAT'
  return 'UNKNOWN'
}

function parseParameters(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isRecord(item)) continue
      const key = asString(item.key)
      if (!key) continue
      out[key] = asString(item.value)
    }
    return out
  }
  if (isRecord(raw)) {
    for (const [key, val] of Object.entries(raw)) {
      if (typeof val === 'string') out[key] = val
    }
  }
  return out
}

function parseFormInputs(raw: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  if (!isRecord(raw)) return out
  for (const [fieldName, wrapper] of Object.entries(raw)) {
    if (!isRecord(wrapper)) continue
    const stringInputs = isRecord(wrapper.stringInputs) ? wrapper.stringInputs : null
    if (stringInputs && Array.isArray(stringInputs.value)) {
      out[fieldName] = stringInputs.value.filter((v): v is string => typeof v === 'string')
      continue
    }
    if (typeof wrapper.value === 'string') {
      out[fieldName] = [wrapper.value]
      continue
    }
    if (Array.isArray(wrapper.value)) {
      out[fieldName] = wrapper.value.filter((v): v is string => typeof v === 'string')
    }
  }
  return out
}

function detectBotMention(message: Record<string, unknown>, argumentText: string): boolean {
  if (argumentText.trim().length > 0) return true
  const annotations = message.annotations
  if (Array.isArray(annotations)) {
    for (const ann of annotations) {
      if (!isRecord(ann)) continue
      if (ann.type !== 'USER_MENTION') continue
      const userMention = isRecord(ann.userMention) ? ann.userMention : null
      const mentionedUser = userMention && isRecord(userMention.user) ? userMention.user : null
      if (mentionedUser?.type === 'BOT') return true
    }
  }
  return false
}

function isExactResetPhrase(text: string): boolean {
  const normalized = text.trim().toLowerCase()
  return normalized === '/new' || normalized === 'new chat'
}

function resolveActor(rawUser: unknown):
  | { ok: true; id: string; name: string; email: string }
  | { ok: false; reason: 'missing_actor' | 'invalid_actor_id' | 'bot_sender' } {
  if (!isRecord(rawUser)) return { ok: false, reason: 'missing_actor' }
  if (rawUser.type === 'BOT') return { ok: false, reason: 'bot_sender' }
  const id = asString(rawUser.name).trim()
  if (!id) return { ok: false, reason: 'missing_actor' }
  if (!CANONICAL_USER_ID_RE.test(id)) return { ok: false, reason: 'invalid_actor_id' }
  const email = asString(rawUser.email).trim()
  const name = asString(rawUser.displayName).trim() || email || id
  return { ok: true, id, name, email }
}

function normalizeMessage(
  format: 'addon' | 'classic',
  message: Record<string, unknown>,
  envelopeSpace: Record<string, unknown> | null,
  envelopeUser: Record<string, unknown> | null,
  appCommandId: string | null,
  fallbackTimeMs: number | null
): NormalizedMessageEvent | IgnoredChatEvent {
  // Reject bot-authored messages to avoid self-reply loops.
  const senderRaw = message.sender ?? envelopeUser
  const actor = resolveActor(senderRaw)
  if (!actor.ok) return { kind: 'ignored', reason: actor.reason }

  const msgSpace = isRecord(message.space) ? message.space : null
  const envSpaceName = envelopeSpace ? asString(envelopeSpace.name).trim() : ''
  const msgSpaceName = msgSpace ? asString(msgSpace.name).trim() : ''
  if (envSpaceName && msgSpaceName && envSpaceName !== msgSpaceName) {
    return { kind: 'ignored', reason: 'contradictory_space' }
  }
  const spaceName = msgSpaceName || envSpaceName
  if (!spaceName) return { kind: 'ignored', reason: 'missing_space' }

  const space = msgSpace ?? envelopeSpace ?? {}
  const spaceType = parseSpaceType(space.type ?? space.spaceType)
  const singleUserBotDm =
    typeof space.singleUserBotDm === 'boolean'
      ? space.singleUserBotDm
      : typeof envelopeSpace?.singleUserBotDm === 'boolean'
        ? envelopeSpace.singleUserBotDm
        : null

  const threadObj = isRecord(message.thread) ? message.thread : null
  const threadName = threadObj ? asString(threadObj.name).trim() || null : null
  const messageName = asString(message.name).trim()
  const text = asString(message.text)
  const argumentText = asString(message.argumentText)
  const hasQuotedMessage = Boolean(message.quotedMessageMetadata)
  const hasBotMention =
    Boolean(appCommandId) ||
    detectBotMention(message, spaceType === 'SPACE' ? argumentText : '')

  const slashMeta = isRecord(message.slashCommand) ? message.slashCommand : null
  const slashCommandId = slashMeta ? asString(slashMeta.commandId).trim() : ''
  const resolvedCommandId = appCommandId || slashCommandId || null

  const effectiveCommandText =
    spaceType === 'SPACE' && argumentText.trim() ? argumentText : text
  const isResetCommand =
    resolvedCommandId === NEW_COMMAND_ID ||
    (!hasQuotedMessage && isExactResetPhrase(effectiveCommandText))

  return {
    kind: 'message',
    format,
    senderId: actor.id,
    senderName: actor.name,
    senderEmail: actor.email,
    spaceName,
    spaceDisplayName: asString(space.displayName).trim(),
    spaceType,
    singleUserBotDm,
    threadName,
    messageName,
    createTimeMs: parseIsoTimeMs(message.createTime) ?? fallbackTimeMs,
    text,
    argumentText,
    hasBotMention,
    hasQuotedMessage,
    isResetCommand,
    appCommandId: resolvedCommandId
  }
}

function normalizeCardClick(
  format: 'addon' | 'classic',
  actorRaw: unknown,
  message: Record<string, unknown> | null,
  envelopeSpace: Record<string, unknown> | null,
  actionName: string,
  parameters: Record<string, string>,
  formInputs: Record<string, string[]>,
  eventTimeMs: number | null
): NormalizedCardClickEvent | IgnoredChatEvent {
  // Card messages are authored by the BOT; always authorize the clicking human actor separately.
  const actor = resolveActor(actorRaw)
  if (!actor.ok) return { kind: 'ignored', reason: actor.reason }

  const msgSpace = message && isRecord(message.space) ? message.space : null
  const envSpaceName = envelopeSpace ? asString(envelopeSpace.name).trim() : ''
  const msgSpaceName = msgSpace ? asString(msgSpace.name).trim() : ''
  if (envSpaceName && msgSpaceName && envSpaceName !== msgSpaceName) {
    return { kind: 'ignored', reason: 'contradictory_space' }
  }
  const spaceName = msgSpaceName || envSpaceName
  if (!spaceName) return { kind: 'ignored', reason: 'missing_space' }

  const space = msgSpace ?? envelopeSpace ?? {}
  const threadObj = message && isRecord(message.thread) ? message.thread : null
  const threadName = threadObj ? asString(threadObj.name).trim() || null : null
  const cardMessageName = message ? asString(message.name).trim() : ''

  return {
    kind: 'card_click',
    format,
    actorId: actor.id,
    actorName: actor.name,
    actorEmail: actor.email,
    spaceName,
    spaceType: parseSpaceType(space.type ?? space.spaceType),
    threadName,
    cardMessageName,
    actionName,
    parameters,
    formInputs,
    eventTimeMs
  }
}

export function normalizeChatEvent(raw: unknown): NormalizedChatEvent | IgnoredChatEvent {
  if (!isRecord(raw)) return { kind: 'ignored', reason: 'invalid_payload' }

  // 1. Workspace Add-on envelope (`chat.*` + `commonEventObject`).
  if (isRecord(raw.chat)) {
    const chat = raw.chat
    const common = isRecord(raw.commonEventObject) ? raw.commonEventObject : {}
    const envelopeUser = isRecord(chat.user) ? chat.user : null
    const envelopeSpace = isRecord(chat.space) ? chat.space : null
    const eventTimeMs = parseIsoTimeMs(chat.eventTime)

    if (isRecord(chat.buttonClickedPayload)) {
      const payload = chat.buttonClickedPayload
      const message = isRecord(payload.message) ? payload.message : null
      const actionMeta = isRecord(payload.action) ? payload.action : {}
      const actionName =
        asString(common.invokedFunction).trim() ||
        asString(actionMeta.actionMethodName).trim() ||
        asString(actionMeta.function).trim()
      const parameters = {
        ...parseParameters(actionMeta.parameters),
        ...parseParameters(common.parameters)
      }
      const formInputs = parseFormInputs(common.formInputs)
      return normalizeCardClick(
        'addon',
        envelopeUser,
        message,
        envelopeSpace,
        actionName,
        parameters,
        formInputs,
        eventTimeMs
      )
    }

    if (isRecord(chat.appCommandPayload)) {
      const payload = chat.appCommandPayload
      const message = isRecord(payload.message) ? payload.message : null
      const cmdMeta = isRecord(payload.appCommandMetadata) ? payload.appCommandMetadata : {}
      const commandId = asString(cmdMeta.appCommandId).trim() || null
      if (!message) {
        return { kind: 'ignored', reason: 'unsupported_event' }
      }
      return normalizeMessage(
        'addon',
        message,
        envelopeSpace,
        envelopeUser,
        commandId,
        eventTimeMs
      )
    }

    if (isRecord(chat.messagePayload)) {
      const payload = chat.messagePayload
      const message = isRecord(payload.message) ? payload.message : null
      const payloadSpace = isRecord(payload.space) ? payload.space : envelopeSpace
      if (!message) return { kind: 'ignored', reason: 'invalid_payload' }
      return normalizeMessage(
        'addon',
        message,
        payloadSpace,
        envelopeUser,
        null,
        eventTimeMs
      )
    }

    return { kind: 'ignored', reason: 'unsupported_event' }
  }

  // 2. Classic Google Chat event envelope (`type: MESSAGE | CARD_CLICKED`).
  const eventType = asString(raw.type)
  const eventTimeMs = parseIsoTimeMs(raw.eventTime)
  const envelopeSpace = isRecord(raw.space) ? raw.space : null
  const envelopeUser = isRecord(raw.user) ? raw.user : null

  if (eventType === 'MESSAGE') {
    const message = isRecord(raw.message) ? raw.message : null
    if (!message) return { kind: 'ignored', reason: 'invalid_payload' }
    return normalizeMessage('classic', message, envelopeSpace, envelopeUser, null, eventTimeMs)
  }

  if (eventType === 'CARD_CLICKED') {
    const message = isRecord(raw.message) ? raw.message : null
    const action = isRecord(raw.action) ? raw.action : {}
    const common = isRecord(raw.common) ? raw.common : {}
    const actionName =
      asString(action.actionMethodName).trim() || asString(common.invokedFunction).trim()
    const parameters = {
      ...parseParameters(action.parameters),
      ...parseParameters(common.parameters)
    }
    const formInputs = parseFormInputs(common.formInputs)
    return normalizeCardClick(
      'classic',
      envelopeUser,
      message,
      envelopeSpace,
      actionName,
      parameters,
      formInputs,
      eventTimeMs
    )
  }

  return { kind: 'ignored', reason: 'unsupported_event' }
}
