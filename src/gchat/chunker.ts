// UTF-8 byte-budgeted, grapheme-safe, fence-safe chunker for Google Chat (32,000-byte limit).
// Fixes himmes's 31,995-byte fenced-line loop by always counting reopen prefix + newline + closing fence.

export const MAX_GCHAT_TEXT_BYTES = 32_000

const FENCE_LINE_RE = /^(`{3,}|~{3,})(.*)$/

type OpenFence = {
  marker: string // e.g. "```" or "~~~"
  opener: string // e.g. "```ts"
}

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null

function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8')
}

function splitGraphemes(s: string): string[] {
  if (!s) return []
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(s), (part) => part.segment)
  }
  return Array.from(s)
}

function takePrefixWithinBytes(
  str: string,
  budgetBytes: number
): { piece: string; rest: string } {
  if (budgetBytes <= 0) return { piece: '', rest: str }
  if (utf8Bytes(str) <= budgetBytes) return { piece: str, rest: '' }

  const graphemes = splitGraphemes(str)
  let acc = ''
  let bytes = 0
  let count = 0
  for (const g of graphemes) {
    const gBytes = utf8Bytes(g)
    if (bytes + gBytes > budgetBytes) break
    acc += g
    bytes += gBytes
    count += 1
  }
  if (count > 0) {
    return { piece: acc, rest: graphemes.slice(count).join('') }
  }

  // Fallback for an exceptionally large single grapheme cluster: split by code points.
  const codePoints = Array.from(str)
  acc = ''
  bytes = 0
  count = 0
  for (const cp of codePoints) {
    const cpBytes = utf8Bytes(cp)
    if (bytes + cpBytes > budgetBytes) break
    acc += cp
    bytes += cpBytes
    count += 1
  }
  if (count > 0) {
    return { piece: acc, rest: codePoints.slice(count).join('') }
  }

  // Absolute forward-progress guarantee (budget smaller than 1 code point).
  return { piece: codePoints[0], rest: codePoints.slice(1).join('') }
}

function updateFenceState(current: OpenFence | null, line: string): OpenFence | null {
  const trimmed = line.trimStart()
  const match = FENCE_LINE_RE.exec(trimmed)
  if (!match) return current
  const marker = match[1]
  const info = match[2] ?? ''
  if (!current) {
    return { marker, opener: `${marker}${info}` }
  }
  // Closing fence: same char, length >= opener marker length, no trailing info.
  if (
    marker[0] === current.marker[0] &&
    marker.length >= current.marker.length &&
    info.trim() === ''
  ) {
    return null
  }
  return current
}

export function chunkTextForGoogleChat(
  text: string,
  maxBytes = MAX_GCHAT_TEXT_BYTES
): string[] {
  if (!text) return ['']
  const normalized = text.replace(/\r\n/g, '\n')
  if (utf8Bytes(normalized) <= maxBytes) return [normalized]

  const lines = normalized.split('\n')
  const chunks: string[] = []
  let buf = ''
  let openFence: OpenFence | null = null
  const maxIterations = Math.max(1_000, lines.length * 8 + Math.ceil(utf8Bytes(normalized) / Math.max(1, maxBytes)) * 8)
  let iterations = 0

  const closingReserve = (fence: OpenFence | null): number =>
    fence ? utf8Bytes(`\n${fence.marker}`) : 0

  const flush = (keepFenceOpen: boolean): void => {
    if (!buf) return
    if (keepFenceOpen && openFence) {
      chunks.push(`${buf}\n${openFence.marker}`)
      buf = openFence.opener
    } else {
      chunks.push(buf)
      buf = ''
    }
  }

  for (let i = 0; i < lines.length; i++) {
    let remaining = lines[i]
    const nextFenceState = updateFenceState(openFence, remaining)
    const isClosingThisLine = Boolean(openFence && !nextFenceState)
    const isOpeningThisLine = Boolean(!openFence && nextFenceState)

    // Keep track of whether the current chunk currently holds only the reopened fence line.
    let firstSegmentOfLine = true
    while (true) {
      iterations += 1
      if (iterations > maxIterations) {
        if (buf) flush(false)
        if (remaining) {
          const { piece } = takePrefixWithinBytes(remaining, maxBytes)
          chunks.push(piece)
        }
        return chunks
      }

      const activeFenceForReserve = isClosingThisLine
        ? null
        : isOpeningThisLine
          ? nextFenceState
          : openFence
      const reserve = closingReserve(activeFenceForReserve)
      const sep = buf ? '\n' : ''
      const candidateBytes = utf8Bytes(buf) + utf8Bytes(sep) + utf8Bytes(remaining) + reserve

      if (candidateBytes <= maxBytes) {
        buf = `${buf}${sep}${remaining}`
        openFence = nextFenceState
        break
      }

      // If buffer has prior real content (not just an empty reopened fence), flush and retry line.
      const onlyReopenedOpener = Boolean(openFence && buf === openFence.opener)
      if (buf && !onlyReopenedOpener) {
        // Don't leave a lone opening fence stranded at the end of a chunk.
        if (isOpeningThisLine && firstSegmentOfLine) {
          flush(false)
        } else {
          flush(Boolean(openFence) && !isClosingThisLine)
        }
        continue
      }

      // Fresh chunk (empty or containing only the reopened fence opener):
      // ALWAYS count reopen prefix + newline + closing fence in the capacity calculation.
      const prefixBytes = buf ? utf8Bytes(buf) + 1 : 0
      const avail = maxBytes - prefixBytes - reserve
      if (avail <= 0) {
        // Pathologically tiny maxBytes relative to fence overhead: split raw line without fence wrapper.
        if (buf) {
          chunks.push(buf)
          buf = ''
        }
        const { piece, rest } = takePrefixWithinBytes(remaining, Math.max(1, maxBytes))
        chunks.push(piece)
        if (!rest) {
          openFence = nextFenceState
          break
        }
        remaining = rest
        firstSegmentOfLine = false
        continue
      }

      const { piece, rest } = takePrefixWithinBytes(remaining, avail)
      const nextSep = buf ? '\n' : ''
      buf = `${buf}${nextSep}${piece}`
      firstSegmentOfLine = false
      if (!rest) {
        openFence = nextFenceState
        break
      }
      if (activeFenceForReserve) {
        chunks.push(`${buf}\n${activeFenceForReserve.marker}`)
        buf = activeFenceForReserve.opener
        openFence = activeFenceForReserve
      } else {
        chunks.push(buf)
        buf = ''
      }
      remaining = rest
    }
  }

  if (buf) {
    flush(Boolean(openFence))
  }
  return chunks.length > 0 ? chunks : ['']
}
