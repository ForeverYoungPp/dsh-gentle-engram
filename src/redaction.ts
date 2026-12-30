/**
 * Explicit-private-block redaction for everything this plugin sends to Engram.
 *
 * Ported from the upstream Pi adapter (`private-redaction.js`). Upstream is
 * explicit that this is a convenience convention, **not** a secret scanner:
 * it only removes content the user deliberately wrapped in `<private>` tags.
 * We deliberately do NOT guess at credentials with regexes — the previous
 * version of this plugin dropped any line matching /password|token|secret/i,
 * which both missed real secrets and discarded useful code.
 *
 * @module dsh-gentle-engram/redaction
 */

const PRIVATE_TAG_PATTERN = /<(\/?)private>/gi

/**
 * Replace every explicit private block with a marker.
 *
 * Nested blocks end at their outer closing tag, matching Engram's current
 * private-block convention; a loose opening tag redacts through the next
 * closing tag only, so later public text is kept.
 */
export function redactPrivateTags(value: string): string {
  const open: number[] = []
  const blocks: Array<[number, number]> = []
  let first = -1
  for (const tag of value.matchAll(PRIVATE_TAG_PATTERN)) {
    const index = tag.index
    if (tag[1] === '') {
      open.push(index)
      if (first < 0) first = index
      continue
    }
    if (open.length === 0) continue
    let start = open.pop() as number
    if (first >= 0) start = first
    first = -1
    while (blocks.length > 0 && (blocks[blocks.length - 1] as [number, number])[1] > start) {
      start = Math.min(start, (blocks.pop() as [number, number])[0])
    }
    blocks.push([start, index + tag[0].length])
  }
  let result = ''
  let copied = 0
  for (const [start, end] of blocks) {
    result += value.slice(copied, start) + '[REDACTED]'
    copied = end
  }
  return result + value.slice(copied)
}

/**
 * Redact a relative URL path, including decoded query values, so a private
 * block cannot leak through a query string.
 */
export function redactUrlPath(path: string): string {
  const redacted = redactPrivateTags(path)
  try {
    const url = new URL(redacted, 'http://engram.local')
    const params = new URLSearchParams()
    for (const [key, value] of url.searchParams.entries()) params.append(key, redactPrivateTags(value))
    const query = params.toString()
    return `${url.pathname}${query ? `?${query}` : ''}${url.hash}`
  } catch {
    return redacted
  }
}

/**
 * Recursively redact strings in an outgoing payload. Object and array shape is
 * preserved; non-string primitives pass through unchanged. Both sides stay
 * `unknown` on purpose: this is a shape-preserving pass-through, not a parser.
 * Narrowing them to `JsonValue` would narrow the client's request body type too,
 * and that then rejects every call site that builds a body with an optional field.
 */
export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactPrivateTags(value)
  if (Array.isArray(value)) return value.map(entry => redactValue(entry))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) out[key] = redactValue(entry)
    return out
  }
  return value
}

/** Redact and trim captured text before it becomes a payload field. */
export function redactText(value: string): string {
  return redactPrivateTags(value).trim()
}
