// Best-effort, read-only local Orca bot avatar resolver (zero external dependencies).
import type { BotAvatar } from '../protocol'

export const KNOWN_MASCOT_IDS = [
  'A1',
  'B1',
  'D1',
  'E1',
  'F1',
  'G1',
  'H1',
  'H2',
  'I1',
  'J1',
  'K2',
  'L2',
  'M1',
  'N1',
  'O1',
  'P3',
  'Q1',
  'R3',
  'S2',
  'T1'
] as const

const KNOWN_MASCOT_SET = new Set<string>(KNOWN_MASCOT_IDS)

export const DEFAULT_MASCOT_BG = '#b3dbf4'
export const MAX_UPLOAD_PNG_BYTES = 2 * 1024 * 1024
export const MAX_MASCOT_SVG_BYTES = 128 * 1024

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
const MACOS_ASSETS_DIR = '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/renderer/assets'

// All fills keep >= 4.5:1 contrast with #ffffff monogram text.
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

export type AvatarBotInput = {
  id: string
  name: string
  environment: string | null
}

export type AvatarFsOps = {
  readdir: (dirPath: string) => string[]
  readFile: (filePath: string) => Uint8Array
  statSize: (filePath: string) => number
  join: (...parts: string[]) => string
  dirname: (filePath: string) => string
}

export type ResolveLocalBotAvatarsInput = {
  bots: readonly AvatarBotInput[]
  homeDir?: string | null
  orcaBinPath?: string | null
  fsOps?: AvatarFsOps
}

export function isValidHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value.trim())
}

function normalizeHexColor(value: unknown): string | undefined {
  return isValidHexColor(value) ? value.trim().toLowerCase() : undefined
}

function hashString(input: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h >>> 0
}

function extractInitials(botName: string, botId: string): string {
  const words = botName.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  if (words.length >= 2) {
    const a = Array.from(words[0])[0] ?? ''
    const b = Array.from(words[1])[0] ?? ''
    return `${a}${b}`.toUpperCase()
  }
  if (words.length === 1) {
    const chars = Array.from(words[0]).slice(0, 2).join('')
    if (chars) return chars.toUpperCase()
  }
  const idChars = Array.from(botId.replace(/[^\p{L}\p{N}]/gu, '')).slice(0, 2).join('')
  return idChars.toUpperCase() || 'BT'
}

export function makeInitialsAvatar(botId: string, botName: string): BotAvatar {
  const color = INITIALS_PALETTE[hashString(botId || botName) % INITIALS_PALETTE.length]
  return {
    kind: 'initials',
    initials: extractInitials(botName, botId),
    backgroundColor: color
  }
}

function hasPngMagic(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_MAGIC.length) return false
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return false
  }
  return true
}

function isValidSvgBytes(bytes: Uint8Array): boolean {
  if (bytes.length === 0 || bytes.length > MAX_MASCOT_SVG_BYTES) return false
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 512)).trimStart()
  if (head.startsWith('<svg')) return true
  return head.startsWith('<?xml') && head.includes('<svg')
}

function isValidEmoji(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('mascot:') || trimmed.startsWith('upload:')) return false
  if (/[<>\\/]/.test(trimmed) || /[\x00-\x1f\x7f]/.test(trimmed)) return false
  if (Array.from(trimmed).length > 16) return false
  // Require at least one non-ASCII code point so plain ASCII tokens do not render as fake emojis.
  return /[^\x00-\x7f]/.test(trimmed)
}

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64')
  }
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

async function createDefaultFsOps(): Promise<{ fsOps: AvatarFsOps; defaultHomeDir: string } | null> {
  try {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const os = await import('node:os')
    return {
      defaultHomeDir: os.homedir(),
      fsOps: {
        readdir: (dirPath) => fs.readdirSync(dirPath),
        readFile: (filePath) => fs.readFileSync(filePath),
        statSize: (filePath) => fs.statSync(filePath).size,
        join: (...parts) => path.join(...parts),
        dirname: (filePath) => path.dirname(filePath)
      }
    }
  } catch {
    return null
  }
}

function buildMascotAssetDirs(orcaBinPath: string | null | undefined, fsOps: AvatarFsOps): string[] {
  const dirs: string[] = []
  const pushUnique = (dir: string) => {
    if (dir && !dirs.includes(dir)) dirs.push(dir)
  }
  if (orcaBinPath && orcaBinPath.trim()) {
    const binDir = fsOps.dirname(orcaBinPath.trim())
    const parentDir = fsOps.dirname(binDir)
    pushUnique(fsOps.join(parentDir, 'app.asar.unpacked', 'out', 'renderer', 'assets'))
    pushUnique(fsOps.join(binDir, 'app.asar.unpacked', 'out', 'renderer', 'assets'))
    pushUnique(fsOps.join(binDir, 'resources', 'app.asar.unpacked', 'out', 'renderer', 'assets'))
  }
  pushUnique(MACOS_ASSETS_DIR)
  return dirs
}

type LocalBotRecord = {
  dir: string
  avatar: unknown
  avatarColor: unknown
}

function scanLocalBots(botsRoot: string, fsOps: AvatarFsOps): Map<string, LocalBotRecord> {
  const records = new Map<string, LocalBotRecord>()
  let entries: string[]
  try {
    entries = fsOps.readdir(botsRoot)
  } catch {
    return records
  }
  const decoder = new TextDecoder('utf-8', { fatal: false })
  for (const entry of entries) {
    const dir = fsOps.join(botsRoot, entry)
    const jsonPath = fsOps.join(dir, 'bot.json')
    try {
      const size = fsOps.statSize(jsonPath)
      if (size <= 0 || size > 64 * 1024) continue
      const parsed = JSON.parse(decoder.decode(fsOps.readFile(jsonPath))) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string' || !parsed.id) {
        continue
      }
      records.set(parsed.id, {
        dir,
        avatar: parsed.avatar,
        avatarColor: parsed.avatarColor
      })
    } catch {
      // Skip malformed or unreadable bot folders safely.
    }
  }
  return records
}

function resolveMascotDataUri(
  mascotId: string,
  assetDirs: readonly string[],
  fsOps: AvatarFsOps,
  cache: Map<string, string | null>
): string | null {
  if (cache.has(mascotId)) return cache.get(mascotId) ?? null
  const matchRe = new RegExp(`^${mascotId}(?:-[A-Za-z0-9._-]+)?\\.svg$`)
  for (const dir of assetDirs) {
    let files: string[]
    try {
      files = fsOps.readdir(dir)
    } catch {
      continue
    }
    const filename = files.find((name) => matchRe.test(name))
    if (!filename) continue
    const svgPath = fsOps.join(dir, filename)
    try {
      const size = fsOps.statSize(svgPath)
      if (size <= 0 || size > MAX_MASCOT_SVG_BYTES) continue
      const bytes = fsOps.readFile(svgPath)
      if (!isValidSvgBytes(bytes)) continue
      const dataUri = `data:image/svg+xml;base64,${toBase64(bytes)}`
      cache.set(mascotId, dataUri)
      return dataUri
    } catch {
      continue
    }
  }
  cache.set(mascotId, null)
  return null
}

function resolveUploadAvatar(record: LocalBotRecord, fsOps: AvatarFsOps): BotAvatar | null {
  const pngPath = fsOps.join(record.dir, 'avatar.png')
  try {
    const size = fsOps.statSize(pngPath)
    if (size <= 0 || size > MAX_UPLOAD_PNG_BYTES) return null
    const bytes = fsOps.readFile(pngPath)
    if (bytes.length === 0 || bytes.length > MAX_UPLOAD_PNG_BYTES || !hasPngMagic(bytes)) {
      return null
    }
    const bg = normalizeHexColor(record.avatarColor)
    return {
      kind: 'image',
      dataUri: `data:image/png;base64,${toBase64(bytes)}`,
      ...(bg ? { backgroundColor: bg } : {}),
      source: 'upload'
    }
  } catch {
    return null
  }
}

export async function resolveLocalBotAvatars(
  input: ResolveLocalBotAvatarsInput
): Promise<Map<string, BotAvatar>> {
  const resolved = new Map<string, BotAvatar>()
  const localBots: AvatarBotInput[] = []
  for (const bot of input.bots) {
    if (bot.environment !== null) {
      resolved.set(bot.id, makeInitialsAvatar(bot.id, bot.name))
    } else {
      localBots.push(bot)
    }
  }
  if (localBots.length === 0) return resolved

  let fsOps = input.fsOps
  let homeDir = input.homeDir
  if (!fsOps || homeDir === undefined) {
    const defaults = await createDefaultFsOps()
    if (!fsOps) fsOps = defaults?.fsOps
    if (homeDir === undefined) homeDir = defaults?.defaultHomeDir
  }

  const trimmedHome = typeof homeDir === 'string' ? homeDir.trim() : ''
  if (!fsOps || !trimmedHome) {
    for (const bot of localBots) {
      resolved.set(bot.id, makeInitialsAvatar(bot.id, bot.name))
    }
    return resolved
  }

  const botsRoot = fsOps.join(trimmedHome, '.orca', 'bots')
  const records = scanLocalBots(botsRoot, fsOps)
  const assetDirs = buildMascotAssetDirs(input.orcaBinPath, fsOps)
  const mascotCache = new Map<string, string | null>()

  for (const bot of localBots) {
    const record = records.get(bot.id)
    if (!record) {
      resolved.set(bot.id, makeInitialsAvatar(bot.id, bot.name))
      continue
    }
    const rawAvatar = typeof record.avatar === 'string' ? record.avatar.trim() : ''
    if (rawAvatar.startsWith('upload:')) {
      resolved.set(bot.id, resolveUploadAvatar(record, fsOps) ?? makeInitialsAvatar(bot.id, bot.name))
      continue
    }
    if (rawAvatar.startsWith('mascot:')) {
      const mascotId = rawAvatar.slice('mascot:'.length)
      if (KNOWN_MASCOT_SET.has(mascotId)) {
        const dataUri = resolveMascotDataUri(mascotId, assetDirs, fsOps, mascotCache)
        if (dataUri) {
          resolved.set(bot.id, {
            kind: 'image',
            dataUri,
            backgroundColor: normalizeHexColor(record.avatarColor) ?? DEFAULT_MASCOT_BG,
            source: 'mascot'
          })
          continue
        }
      }
      resolved.set(bot.id, makeInitialsAvatar(bot.id, bot.name))
      continue
    }
    if (isValidEmoji(rawAvatar)) {
      const bg = normalizeHexColor(record.avatarColor)
      resolved.set(bot.id, {
        kind: 'emoji',
        emoji: rawAvatar,
        ...(bg ? { backgroundColor: bg } : {})
      })
      continue
    }
    resolved.set(bot.id, makeInitialsAvatar(bot.id, bot.name))
  }

  return resolved
}
