import { describe, expect, it } from 'vitest'
import { iterateVisibleCharacters, truncateToVisibleCharacters } from './text'

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      const prev = text.charCodeAt(i - 1)
      if (!(prev >= 0xd800 && prev <= 0xdbff)) return true
    }
  }
  return false
}

describe('iterateVisibleCharacters', () => {
  it('keeps plain ASCII characters as single-character clusters', () => {
    expect(Array.from(iterateVisibleCharacters('hello'))).toEqual(['h', 'e', 'l', 'l', 'o'])
  })

  it('keeps a combining accent attached to its base letter', () => {
    // 'é' as e + combining acute accent (U+0301)
    const text = 'e\u0301'
    expect(Array.from(iterateVisibleCharacters(text))).toEqual(['e\u0301'])
  })

  it('keeps emoji ZWJ sequences together', () => {
    // Family emoji: man + ZWJ + woman + ZWJ + girl
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
    expect(Array.from(iterateVisibleCharacters(family))).toEqual([family])
  })

  it('keeps emoji with skin tone modifier together', () => {
    const wavingHand = '\u{1F44B}\u{1F3FD}'
    expect(Array.from(iterateVisibleCharacters(wavingHand))).toEqual([wavingHand])
  })

  it('keeps emoji with variation selector together', () => {
    const heart = '❤️' // ❤ U+2764 + U+FE0F
    expect(Array.from(iterateVisibleCharacters(heart))).toEqual([heart])
  })

  it('keeps regional indicator flag pairs together', () => {
    const flag = '🇨🇳' // U+1F1E8 + U+1F1F3
    expect(Array.from(iterateVisibleCharacters(flag))).toEqual([flag])
  })

  it('splits adjacent independent emoji', () => {
    expect(Array.from(iterateVisibleCharacters('😀👍'))).toEqual(['😀', '👍'])
  })

  it('mixes regular text with emoji clusters', () => {
    expect(Array.from(iterateVisibleCharacters('a😀b'))).toEqual(['a', '😀', 'b'])
  })
})

describe('truncateToVisibleCharacters', () => {
  it('returns the full string when it already fits', () => {
    const result = truncateToVisibleCharacters('hello world', 50)
    expect(result).toEqual({
      text: 'hello world',
      length: 11,
      truncated: false,
      originalLength: 11,
    })
  })

  it('does not degrade ordinary English text at the boundary', () => {
    const text = 'The quick brown fox'
    const result = truncateToVisibleCharacters(text, 9)
    expect(result.text).toBe('The quick')
    expect(result.truncated).toBe(true)
    expect(result.length).toBe(9)
    expect(result.originalLength).toBe(text.length)
  })

  it('never cuts a surrogate pair in half', () => {
    const text = 'ab😀cd'
    // '😀' occupies code units 2-3. A limit of 3 would naively leave a lone high surrogate.
    const result = truncateToVisibleCharacters(text, 3)
    expect(result.text).toBe('ab')
    // The output must remain valid Unicode with no lone surrogate.
    expect(Array.from(result.text)).toHaveLength(2)
    expect(result.truncated).toBe(true)
  })

  it('keeps an emoji whole when it fits and drops it when it does not', () => {
    const text = 'a😀'
    const fits = truncateToVisibleCharacters(text, 3)
    expect(fits.text).toBe('a😀')
    expect(fits.truncated).toBe(false)

    const doesNotFit = truncateToVisibleCharacters(text, 2)
    expect(doesNotFit.text).toBe('a')
    expect(doesNotFit.truncated).toBe(true)
  })

  it('does not leave a combining mark dangling at the end', () => {
    const text = 'ae\u0301z' // 'a', 'é' (e + combining acute), 'z'
    // A naive slice at 2 would return 'a' + combining accent with no base; length 3 keeps the cluster.
    const atTwo = truncateToVisibleCharacters(text, 2)
    expect(atTwo.text).toBe('a')

    const atThree = truncateToVisibleCharacters(text, 3)
    expect(atThree.text).toBe('ae\u0301')
    expect(Array.from(iterateVisibleCharacters(atThree.text)).pop()).toBe('e\u0301')
  })

  it('keeps a ZWJ emoji sequence intact instead of splitting it', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
    const text = `x${family}`
    // Any limit inside the multi-unit sequence drops the whole family rather than half of it.
    const partial = truncateToVisibleCharacters(text, family.length)
    expect(partial.text).toBe('x')

    const full = truncateToVisibleCharacters(text, text.length)
    expect(full.text).toBe(text)
    expect(full.truncated).toBe(false)
  })

  it('handles empty input and non-positive limits', () => {
    expect(truncateToVisibleCharacters('', 10)).toEqual({
      text: '',
      length: 0,
      truncated: false,
      originalLength: 0,
    })
    expect(truncateToVisibleCharacters('abc', 0)).toEqual({
      text: '',
      length: 0,
      truncated: true,
      originalLength: 3,
    })
  })

  it('returns an empty string when even the first visible character does not fit', () => {
    const family = '\u{1F468}\u200D\u{1F469}'
    const result = truncateToVisibleCharacters(family, 2)
    expect(result.text).toBe('')
    expect(result.truncated).toBe(true)
    expect(result.originalLength).toBe(family.length)
  })

  it('preserves plain English verbatim when it fits within the limit', () => {
    const sentence = 'The quick brown fox jumps over the lazy dog.'
    const result = truncateToVisibleCharacters(sentence, sentence.length)
    expect(result.text).toBe(sentence)
    expect(result.truncated).toBe(false)
  })

  it('never emits a lone surrogate for any boundary of an emoji-heavy string', () => {
    const text = 'Hello 👨‍👩‍👧 world 🇨🇳 ❤️ end'
    for (let limit = 0; limit <= text.length; limit++) {
      const result = truncateToVisibleCharacters(text, limit)
      expect(hasLoneSurrogate(result.text)).toBe(false)
      expect(result.length).toBeLessThanOrEqual(limit)
    }
  })
})
