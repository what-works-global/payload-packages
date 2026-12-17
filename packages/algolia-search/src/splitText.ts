/**
 * Where text may be divided, best first: after a paragraph, after a sentence,
 * after a word, and — for one unbroken run longer than a whole part — between
 * characters.
 */
const boundaries = [/(?<=\n)/, /(?<=[.!?]\s|[。！？])/, /(?<=\s)/, /(?<=.)/su]

const encoder = new TextEncoder()
const byteLength = (text: string): number => encoder.encode(text).length

/**
 * Divide text into parts of at most `maxBytes`, filling each one before
 * starting the next and only using a worse boundary when a single piece is too
 * long. Measured in UTF-8 bytes because that is what Algolia limits: a Chinese
 * character takes three.
 */
export const splitText = (text: string, maxBytes: number, boundary = 0): string[] => {
  const whole = text.trim()
  if (!whole) {
    return []
  }
  if (boundary === boundaries.length || byteLength(whole) <= maxBytes) {
    return [whole]
  }

  const parts: string[] = []
  let current = ''
  let currentBytes = 0
  const finishCurrent = (): void => {
    if (current.trim()) {
      parts.push(current.trim())
    }
    current = ''
    currentBytes = 0
  }

  for (const piece of text.split(boundaries[boundary])) {
    const pieceBytes = byteLength(piece)
    if (currentBytes + pieceBytes > maxBytes) {
      finishCurrent()
    }
    if (pieceBytes > maxBytes) {
      parts.push(...splitText(piece, maxBytes, boundary + 1))
      continue
    }
    current += piece
    currentBytes += pieceBytes
  }
  finishCurrent()
  return parts
}
