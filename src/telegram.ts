import { request as httpsRequest } from 'node:https'
import { buffer } from 'node:stream/consumers'

/** Outbound HTTPS calls give up after this long rather than hanging forever
 *  on a stalled connection (e.g. a cron job stuck indefinitely). */
const REQUEST_TIMEOUT_MS = 15_000
const MESSAGE_LIMIT = 4_096
const FORMAT_LIMIT = 100
const CONTINUED_REPORT = '📊 <b>OCI Cost Report</b>  <i>(continued)</i>\n'

// The report renderer only emits these tags and escape sequences. Their
// combined length stays under Telegram's separate 32 KiB raw text limit.
function reportSize(html: string) {
  let formats = 0
  const text = html.replace(/<\/?(?:b|i|code)>/g, (tag) => {
    if (!tag.startsWith('</')) formats += 1
    return ''
  }).replace(/&(?:amp|lt|gt);/g, '&')
  return { characters: Array.from(text).length, formats }
}

export function splitTelegramReport(html: string): string[] {
  const size = reportSize(html)
  if (size.characters <= MESSAGE_LIMIT && size.formats <= FORMAT_LIMIT) return [html]

  const chunks: string[] = []
  const openTags: string[] = []
  const heading = reportSize(CONTINUED_REPORT)
  let chunk = ''
  let characters = 0
  let formats = 0

  const finishChunk = () => {
    const closingTags = [...openTags].reverse().map((tag) => `</${tag}>`).join('')
    chunks.push(chunk + closingTags)
    chunk = CONTINUED_REPORT + openTags.map((tag) => `<${tag}>`).join('')
    characters = heading.characters
    formats = heading.formats + openTags.length
  }

  for (const line of html.split(/(?<=\n)/u)) {
    const lineSize = reportSize(line)
    // Prefer leaving a whole line intact. A single oversized line can still span messages.
    const fitsNext = lineSize.characters + heading.characters <= MESSAGE_LIMIT
      && lineSize.formats + heading.formats + openTags.length <= FORMAT_LIMIT
    const exceedsCurrent = characters + lineSize.characters > MESSAGE_LIMIT || formats + lineSize.formats > FORMAT_LIMIT
    if (fitsNext && exceedsCurrent) finishChunk()

    for (const [token, tag] of line.matchAll(/<\/?(b|i|code)>|&(?:amp|lt|gt);|./gsu)) {
      if (tag) {
        if (token.startsWith('</')) openTags.pop()
        else {
          if (formats === FORMAT_LIMIT) finishChunk()
          formats += 1
          openTags.push(tag)
        }
      } else {
        if (characters === MESSAGE_LIMIT) finishChunk()
        characters += 1
      }
      chunk += token
    }
  }

  chunks.push(chunk)
  return chunks
}

/**
 * Sends a Telegram message via the Bot API. Generalized from
 * ~/Projects/oci-traffic-report/report.js's `sendTelegram` (which hardcoded
 * the token/chat_id at module scope) into a pure function taking both as
 * arguments, so callers control where the credential comes from.
 */
export function sendTelegram(
  botToken: string,
  chatId: string,
  text: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' })
    const req = httpsRequest(
      {
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${botToken}/sendMessage`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      (res) => {
        buffer(res).then(
          (body) => resolve({ status: res.statusCode ?? 0, body: body.toString('utf8') }),
          (cause) => reject(new Error('Telegram response was interrupted', { cause })),
        )
      },
    )
    req.on('error', reject)
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error(`request to api.telegram.org timed out after ${REQUEST_TIMEOUT_MS}ms`))
    })
    req.write(body)
    req.end()
  })
}
