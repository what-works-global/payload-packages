import { describe, expect, it } from 'vitest'

import { splitText } from '../src/splitText.js'

const bytes = (text: string) => new TextEncoder().encode(text).length

describe('splitText', () => {
  it('leaves text that fits alone, and makes nothing of blank text', () => {
    expect(splitText('One.\nTwo.', 100)).toEqual(['One.\nTwo.'])
    expect(splitText(' \n ', 100)).toEqual([])
  })

  it('divides after paragraphs, filling each part before starting another', () => {
    expect(splitText('aaaa\nbbbb\ncccc\ndddd', 10)).toEqual(['aaaa\nbbbb', 'cccc\ndddd'])
  })

  it('divides a paragraph that is too long after a sentence, then after a word', () => {
    expect(splitText('First one. Second one. Third.', 12)).toEqual([
      'First one.',
      'Second one.',
      'Third.',
    ])
    expect(splitText('several words without a stop', 14)).toEqual([
      'several words',
      'without a stop',
    ])
  })

  it('counts bytes, and never cuts a character in half', () => {
    const parts = splitText('哈尔滨工业大学𠮷𠮷', 8)
    expect(parts.join('')).toBe('哈尔滨工业大学𠮷𠮷')
    expect(Math.max(...parts.map(bytes))).toBeLessThanOrEqual(8)
  })

  it('loses no words and never goes over, whatever the size', () => {
    const text = Array.from(
      { length: 40 },
      (_, i) => `Paragraph ${i} has a sentence. And ${'another '.repeat(i % 7)}one.`,
    ).join('\n')
    for (const size of [20, 57, 200, 1000]) {
      const parts = splitText(text, size)
      expect(Math.max(...parts.map(bytes))).toBeLessThanOrEqual(size)
      expect(parts.join(' ').split(/\s+/)).toEqual(text.split(/\s+/))
    }
  })
})
