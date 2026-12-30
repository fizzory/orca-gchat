// Unit tests for local read-only Orca bot avatar resolution.
import { assert, test } from 'orca/testing'
import {
  DEFAULT_MASCOT_BG,
  isValidHexColor,
  makeInitialsAvatar,
  MAX_MASCOT_SVG_BYTES,
  MAX_UPLOAD_PNG_BYTES,
  resolveLocalBotAvatars,
  type AvatarFsOps
} from './avatars'

function makeMemoryFs(files: Record<string, Uint8Array | string>): {
  fsOps: AvatarFsOps
  calls: string[]
} {
  const calls: string[] = []
  const normalized = new Map<string, Uint8Array>()
  const encoder = new TextEncoder()
  for (const [k, v] of Object.entries(files)) {
    normalized.set(k, typeof v === 'string' ? encoder.encode(v) : v)
  }
  const join = (...parts: string[]) => parts.join('/').replace(/\/+/g, '/').replace(/\/$/, '')
  const dirname = (p: string) => {
    const idx = p.lastIndexOf('/')
    return idx <= 0 ? '/' : p.slice(0, idx)
  }
  const fsOps: AvatarFsOps = {
    join,
    dirname,
    readdir: (dirPath) => {
      calls.push(`readdir:${dirPath}`)
      const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`
      const out = new Set<string>()
      let found = false
      for (const key of normalized.keys()) {
        if (key.startsWith(prefix)) {
          found = true
          const rest = key.slice(prefix.length)
          out.add(rest.split('/')[0])
        }
      }
      if (!found) throw new Error(`ENOENT: ${dirPath}`)
      return [...out]
    },
    statSize: (filePath) => {
      calls.push(`stat:${filePath}`)
      const data = normalized.get(filePath)
      if (!data) throw new Error(`ENOENT: ${filePath}`)
      return data.length
    },
    readFile: (filePath) => {
      calls.push(`read:${filePath}`)
      const data = normalized.get(filePath)
      if (!data) throw new Error(`ENOENT: ${filePath}`)
      return data
    }
  }
  return { fsOps, calls }
}

const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const VALID_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>'
const ASSETS_DIR = '/opt/orca/Contents/Resources/app.asar.unpacked/out/renderer/assets'

test('isValidHexColor accepts 6-digit hex only', () => {
  assert.equal(isValidHexColor('#b3dbf4'), true)
  assert.equal(isValidHexColor('#1A2B3C'), true)
  assert.equal(isValidHexColor('#fff'), false)
  assert.equal(isValidHexColor('red'), false)
  assert.equal(isValidHexColor('#123456;background:url(x)'), false)
})

test('resolveLocalBotAvatars loads mascot SVGs with custom and default avatarColor', async () => {
  const { fsOps } = makeMemoryFs({
    '/mock/tester/.orca/bots/helper/bot.json': JSON.stringify({
      id: 'b-custom',
      avatar: 'mascot:A1',
      avatarColor: '#C9B8E8'
    }),
    '/mock/tester/.orca/bots/docs/bot.json': JSON.stringify({
      id: 'b-default',
      avatar: 'mascot:B1'
    }),
    [`${ASSETS_DIR}/A1-abc123.svg`]: VALID_SVG,
    [`${ASSETS_DIR}/B1-def456.svg`]: `<?xml version="1.0"?>\n${VALID_SVG}`
  })

  const map = await resolveLocalBotAvatars({
    bots: [
      { id: 'b-custom', name: 'Helper Bot', environment: null },
      { id: 'b-default', name: 'Docs Bot', environment: null }
    ],
    homeDir: '/mock/tester',
    orcaBinPath: '/opt/orca/Contents/Resources/bin/orca',
    fsOps
  })

  const custom = map.get('b-custom')
  assert.equal(custom?.kind, 'image')
  if (custom?.kind === 'image') {
    assert.equal(custom.source, 'mascot')
    assert.equal(custom.backgroundColor, '#c9b8e8')
    assert.ok(custom.dataUri.startsWith('data:image/svg+xml;base64,'))
  }

  const def = map.get('b-default')
  assert.equal(def?.kind, 'image')
  if (def?.kind === 'image') {
    assert.equal(def.source, 'mascot')
    assert.equal(def.backgroundColor, DEFAULT_MASCOT_BG)
  }
})

test('resolveLocalBotAvatars rejects unknown mascot IDs, non-SVG files, and oversized SVGs', async () => {
  const oversized = `<svg>${'a'.repeat(MAX_MASCOT_SVG_BYTES + 10)}</svg>`
  const { fsOps } = makeMemoryFs({
    '/mock/tester/.orca/bots/unknown/bot.json': JSON.stringify({
      id: 'b-unknown',
      avatar: 'mascot:Z9'
    }),
    '/mock/tester/.orca/bots/nonsvg/bot.json': JSON.stringify({
      id: 'b-nonsvg',
      avatar: 'mascot:D1'
    }),
    '/mock/tester/.orca/bots/big/bot.json': JSON.stringify({
      id: 'b-big',
      avatar: 'mascot:E1'
    }),
    [`${ASSETS_DIR}/Z9-bad.svg`]: VALID_SVG,
    [`${ASSETS_DIR}/D1-html.svg`]: '<html><body>nope</body></html>',
    [`${ASSETS_DIR}/E1-big.svg`]: oversized
  })

  const map = await resolveLocalBotAvatars({
    bots: [
      { id: 'b-unknown', name: 'Unknown Bot', environment: null },
      { id: 'b-nonsvg', name: 'Html Bot', environment: null },
      { id: 'b-big', name: 'Big Bot', environment: null }
    ],
    homeDir: '/mock/tester',
    orcaBinPath: '/opt/orca/Contents/Resources/bin/orca',
    fsOps
  })

  assert.equal(map.get('b-unknown')?.kind, 'initials')
  assert.equal(map.get('b-nonsvg')?.kind, 'initials')
  assert.equal(map.get('b-big')?.kind, 'initials')
})

test('resolveLocalBotAvatars validates uploaded PNG magic bytes and 2 MiB size limit', async () => {
  const badMagic = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0])
  const tooBig = new Uint8Array(MAX_UPLOAD_PNG_BYTES + 1)
  tooBig.set(VALID_PNG, 0)

  const { fsOps } = makeMemoryFs({
    '/mock/tester/.orca/bots/ok/bot.json': JSON.stringify({
      id: 'b-ok',
      avatar: 'upload:1',
      avatarColor: '#fef08a'
    }),
    '/mock/tester/.orca/bots/ok/avatar.png': VALID_PNG,
    '/mock/tester/.orca/bots/badmagic/bot.json': JSON.stringify({
      id: 'b-badmagic',
      avatar: 'upload:1'
    }),
    '/mock/tester/.orca/bots/badmagic/avatar.png': badMagic,
    '/mock/tester/.orca/bots/toobig/bot.json': JSON.stringify({
      id: 'b-toobig',
      avatar: 'upload:1'
    }),
    '/mock/tester/.orca/bots/toobig/avatar.png': tooBig
  })

  const map = await resolveLocalBotAvatars({
    bots: [
      { id: 'b-ok', name: 'Upload Ok', environment: null },
      { id: 'b-badmagic', name: 'Bad Magic', environment: null },
      { id: 'b-toobig', name: 'Too Big', environment: null }
    ],
    homeDir: '/mock/tester',
    fsOps
  })

  const ok = map.get('b-ok')
  assert.equal(ok?.kind, 'image')
  if (ok?.kind === 'image') {
    assert.equal(ok.source, 'upload')
    assert.equal(ok.backgroundColor, '#fef08a')
    assert.ok(ok.dataUri.startsWith('data:image/png;base64,'))
  }
  assert.equal(map.get('b-badmagic')?.kind, 'initials')
  assert.equal(map.get('b-toobig')?.kind, 'initials')
})

test('resolveLocalBotAvatars supports emoji avatars and skips FS for remote bots', async () => {
  const { fsOps, calls } = makeMemoryFs({
    '/mock/tester/.orca/bots/emoji/bot.json': JSON.stringify({
      id: 'b-emoji',
      avatar: '🛠️',
      avatarColor: '#1e293b'
    })
  })

  const remoteOnly = await resolveLocalBotAvatars({
    bots: [{ id: 'b-remote', name: 'Ops Bot', environment: 'remote-ops-host' }],
    homeDir: '/mock/tester',
    fsOps
  })
  assert.deepEqual(remoteOnly.get('b-remote'), makeInitialsAvatar('b-remote', 'Ops Bot'))
  assert.equal(calls.length, 0)

  const mixed = await resolveLocalBotAvatars({
    bots: [
      { id: 'b-emoji', name: 'Tool Bot', environment: null },
      { id: 'b-remote', name: 'Ops Bot', environment: 'remote-ops-host' }
    ],
    homeDir: '/mock/tester',
    fsOps
  })
  assert.deepEqual(mixed.get('b-emoji'), {
    kind: 'emoji',
    emoji: '🛠️',
    backgroundColor: '#1e293b'
  })
  assert.equal(mixed.get('b-remote')?.kind, 'initials')
})

test('resolveLocalBotAvatars handles missing bots directory and malformed bot.json safely', async () => {
  const empty = makeMemoryFs({})
  const missing = await resolveLocalBotAvatars({
    bots: [{ id: 'b-1', name: 'Solo Bot', environment: null }],
    homeDir: '/mock/missing',
    fsOps: empty.fsOps
  })
  assert.equal(missing.get('b-1')?.kind, 'initials')

  const corrupt = makeMemoryFs({
    '/mock/tester/.orca/bots/bad/bot.json': '{not json',
    '/mock/tester/.orca/bots/good/bot.json': JSON.stringify({ id: 'b-good', avatar: '📚' })
  })
  const map = await resolveLocalBotAvatars({
    bots: [
      { id: 'b-bad', name: 'Bad Bot', environment: null },
      { id: 'b-good', name: 'Good Bot', environment: null }
    ],
    homeDir: '/mock/tester',
    fsOps: corrupt.fsOps
  })
  assert.equal(map.get('b-bad')?.kind, 'initials')
  assert.equal(map.get('b-good')?.kind, 'emoji')
})

test('makeInitialsAvatar preserves Unicode initials for non-Latin bot names', () => {
  const th = makeInitialsAvatar('b-th', 'ผู้ช่วย ข้อมูล')
  assert.equal(th.kind, 'initials')
  if (th.kind === 'initials') assert.equal(th.initials, 'ผข')

  const ja = makeInitialsAvatar('b-ja', '運用ボット')
  assert.equal(ja.kind, 'initials')
  if (ja.kind === 'initials') assert.equal(ja.initials, '運用')
})
