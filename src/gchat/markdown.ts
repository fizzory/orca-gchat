// Dialect-aware formatter for Google Chat (MARKUP_SYNTAX_MARKDOWN vs MARKUP_SYNTAX_CHAT).
// Protects fenced code, inline code, bare URLs, snake_case identifiers, and Thai punctuation.

export type MarkupSyntax = 'MARKUP_SYNTAX_MARKDOWN' | 'MARKUP_SYNTAX_CHAT'

const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/
const TRAILING_PUNCT_RE = /([.,;:!?)\]}]+)$/

function convertPipeTables(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let i = 0
  let inFence = false

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trimStart()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      out.push(line)
      i += 1
      continue
    }
    if (
      !inFence &&
      line.includes('|') &&
      i + 1 < lines.length &&
      TABLE_SEP_RE.test(lines[i + 1])
    ) {
      const tableLines: string[] = [line]
      i += 2 // skip separator row
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        tableLines.push(lines[i])
        i += 1
      }
      const rows = tableLines.map((row) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((cell) => cell.trim())
      )
      const colCount = Math.max(...rows.map((r) => r.length))
      const widths = new Array<number>(colCount).fill(0)
      for (const row of rows) {
        for (let c = 0; c < colCount; c++) {
          widths[c] = Math.max(widths[c], (row[c] ?? '').length)
        }
      }
      out.push('```')
      rows.forEach((row, rowIdx) => {
        const padded = widths.map((w, c) => (row[c] ?? '').padEnd(w)).join('  ')
        out.push(padded.trimEnd())
        if (rowIdx === 0) {
          out.push(widths.map((w) => '-'.repeat(Math.max(w, 1))).join('  '))
        }
      })
      out.push('```')
      continue
    }
    out.push(line)
    i += 1
  }
  return out.join('\n')
}

export function formatForGoogleChat(
  input: string,
  syntax: MarkupSyntax = 'MARKUP_SYNTAX_MARKDOWN'
): string {
  if (!input) return ''
  const withTables = convertPipeTables(input.replace(/\r\n/g, '\n'))

  const tokens: string[] = []
  const stash = (value: string): string => {
    const id = tokens.length
    tokens.push(value)
    return `\uE000TOK${id}\uE001`
  }

  // 1. Protect fenced code blocks verbatim.
  let text = withTables.replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2(?=\n|$)/g, (m) => stash(m))

  // 2. Protect inline code spans verbatim.
  text = text.replace(/`[^`\n]+`/g, (m) => stash(m))

  // 3. Transform Markdown links `[label](https://...)` before stashing bare URLs.
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
    if (syntax === 'MARKUP_SYNTAX_CHAT') {
      return stash(`<${url}|${label}>`)
    }
    return stash(`[${label}](${url})`)
  })

  // 4. Protect bare URLs (keeping trailing prose punctuation outside the link).
  text = text.replace(/https?:\/\/[^\s<>]+/g, (rawUrl) => {
    const match = TRAILING_PUNCT_RE.exec(rawUrl)
    if (match) {
      const clean = rawUrl.slice(0, -match[1].length)
      return `${stash(clean)}${match[1]}`
    }
    return stash(rawUrl)
  })

  // 5. Neutralize unintended broadcast mentions.
  text = text.replace(/<users\/all>/gi, '@\u200Ball')
  text = text.replace(/(^|[\s(])@all(?=$|[\s).,!?:;])/gi, '$1@\u200Ball')

  // 6. Convert Markdown headings to bold standalone lines.
  text = text.replace(/^#{1,6}\s+(.+)$/gm, (_m, heading: string) => {
    const clean = heading.trim()
    return syntax === 'MARKUP_SYNTAX_CHAT' ? `*${clean}*` : `**${clean}**`
  })

  // 7. Dialect-specific inline transforms (strictly avoiding snake_case and a*b_c).
  if (syntax === 'MARKUP_SYNTAX_CHAT') {
    // Convert **bold** or __bold__ to *bold*
    text = text.replace(/\*\*([^\n*]+?)\*\*/g, '\uE002$1\uE003')
    text = text.replace(/(^|[^\w])__([^\n_]+?)__(?=$|[^\w])/g, '$1\uE002$2\uE003')
    // Convert ~~strike~~ to ~strike~
    text = text.replace(/~~([^\n~]+?)~~/g, '~$1~')
    // Restore bold markers as Chat single-asterisk bold
    text = text.replace(/\uE002/g, '*').replace(/\uE003/g, '*')
  }

  // 8. Restore all protected spans verbatim (iterating in reverse handles nested stashes).
  for (let i = tokens.length - 1; i >= 0; i--) {
    text = text.replaceAll(`\uE000TOK${i}\uE001`, tokens[i])
  }
  return text
}
