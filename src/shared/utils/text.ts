/**
 * Unicode-safe text helpers.
 *
 * String.prototype.slice counts UTF-16 code units, so a plain `text.slice(0, max)` can cut a
 * surrogate pair (emoji, rare CJK ideographs) in half or leave a combining mark (accents,
 * variation selectors, ZWJ sequences) dangling at the end. The broken output can then be
 * rejected by the next model request whose input validation forbids lone surrogates.
 *
 * These helpers always end the returned text on a complete visible character.
 */

/** Zero-width joiner, used inside emoji family/role/flag sequences. */
const ZWJ = 0x200d
/** Variation selectors VS1–VS16 (U+FE00–U+FE0F), including the emoji presentation selector. */
const isVariationSelector = (codePoint: number) => codePoint >= 0xfe00 && codePoint <= 0xfe0f
/** Regional indicator symbols pair up to encode flag emoji. */
const isRegionalIndicator = (codePoint: number) => codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff

/**
 * The combining marks that attach to the preceding base character and therefore must never be
 * the first character of a truncated string. Covers the Unicode combining-mark blocks plus the
 * skin-tone modifiers commonly used in emoji sequences.
 */
function isCombiningMark(codePoint: number): boolean {
  return (
    (codePoint >= 0x0300 && codePoint <= 0x036f) || // Combining Diacritical Marks
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) || // Combining Diacritical Marks Extended
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) || // Combining Diacritical Marks Supplement
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) || // Combining Diacritical Marks for Symbols
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) || // Combining Half Marks
    (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff) // Emoji Modifier Fitzpatrick (skin tones)
  )
}

/**
 * Iterates over the "grapheme-ish" clusters of `text`: each yielded value is a complete visible
 * character, including its combining marks, variation selectors and ZWJ-joined emoji pieces.
 *
 * This deliberately avoids Intl.Segmenter so behavior stays identical across the renderer, the
 * Electron main process and the native shells without relying on ICU data availability.
 */
export function* iterateVisibleCharacters(text: string): Generator<string> {
  const codePoints = Array.from(text)
  let cluster = ''
  let pendingRegionalIndicator = false

  const flush = function* () {
    if (cluster) {
      yield cluster
      cluster = ''
    }
  }

  for (let i = 0; i < codePoints.length; i++) {
    const char = codePoints[i]
    const codePoint = char.codePointAt(0) ?? 0

    if (cluster) {
      const previousCodePoint = Array.from(cluster).pop()?.codePointAt(0) ?? 0
      // Continue the current cluster for every mark that visually attaches to the previous char.
      if (
        isCombiningMark(codePoint) ||
        isVariationSelector(codePoint) ||
        previousCodePoint === ZWJ
      ) {
        cluster += char
        continue
      }
      if (codePoint === ZWJ) {
        // The following base char belongs to the same emoji sequence.
        cluster += char
        continue
      }
      // The two regional indicators of a flag emoji stay together.
      if (pendingRegionalIndicator && isRegionalIndicator(codePoint)) {
        cluster += char
        pendingRegionalIndicator = false
        continue
      }
      yield* flush()
    }

    cluster = char
    pendingRegionalIndicator = isRegionalIndicator(codePoint)
  }
  yield* flush()
}

export interface TruncatedText {
  /** The text cut on a complete visible character boundary. */
  text: string
  /** Length in UTF-16 code units (the same unit as String.prototype.length). */
  length: number
  /** Whether any characters were dropped. */
  truncated: boolean
  /** Length of the original text in UTF-16 code units. */
  originalLength: number
}

/**
 * Truncates `text` to at most `maxLength` UTF-16 code units while ending on a complete visible
 * character. When the boundary falls inside a surrogate pair, an emoji sequence or a combining
 * sequence, the whole trailing cluster is dropped rather than emitting broken output.
 *
 * Plain ASCII/English text is unaffected: as long as it fits, every character is preserved.
 */
export function truncateToVisibleCharacters(text: string, maxLength: number): TruncatedText {
  const originalLength = text.length
  if (maxLength <= 0 || text.length === 0) {
    return { text: '', length: 0, truncated: text.length > 0, originalLength }
  }
  if (text.length <= maxLength) {
    return { text, length: text.length, truncated: false, originalLength }
  }

  let result = ''
  for (const cluster of iterateVisibleCharacters(text)) {
    if (result.length + cluster.length > maxLength) break
    result += cluster
  }

  return {
    text: result,
    length: result.length,
    truncated: result.length < text.length,
    originalLength,
  }
}
