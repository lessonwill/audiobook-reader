import { sanitizeForSpeech } from './segment'
import type { VoicePrefs } from './tts'
import type { Chapter, Settings } from './types'

export interface Passage {
  start: number
  sentences: string[]
}

// Keep the original sentence indexes for progress, bookmarks and navigation.
export function planChapter(chapter: Chapter, group: boolean): Passage[] {
  const passages: Passage[] = []
  let pending: string[] = []
  let start = 0
  let length = 0
  function flush() {
    if (!pending.length) return
    passages.push({ start, sentences: pending })
    start += pending.length
    pending = []
    length = 0
  }

  for (const block of chapter.blocks) {
    const lines = block.sentences.map(sanitizeForSpeech)
    // Keep headings, quotations, dialogue turns and structural breaks separate.
    const prose = block.tag === 'p' && !/^["'\u2018\u201c\u300c\u300e\u2014]/.test(lines[0] ?? '')
    if (!prose || length >= 100 || lines.join(' ').length >= 100) flush()
    for (const text of lines) {
      if (!text || length + text.length > 300 || pending.length >= 16) flush()
      pending.push(text)
      length += text.length + 1
      if (!text || !group || length >= 200) flush()
    }
    if (!prose) flush()
  }
  flush()
  return passages
}

// A custom gap requires individual clips. Separate language voices may use
// several synthesis turns, which do not share a single timing reference.
export function canGroup(settings: Settings): boolean {
  return settings.sentenceGap === 0 && settings.singleVoiceMixed
}

export function createChapterRequests(chapter: Chapter, settings: Settings): string[][] {
  return planChapter(chapter, canGroup(settings))
    .map(p => p.sentences)
    .filter(lines => lines[0])
}

export function speechUrl(sentences: string[], prefs: VoicePrefs): string {
  const base = (prefs.apiBase || '').replace(/\/+$/, '')
  const zh = prefs.cloudZhVoice || 'zh-CN-XiaoxiaoNeural'
  const q = new URLSearchParams({
    text: sentences.join(' '),
    zh,
    en: prefs.singleVoiceMixed ? zh : prefs.cloudEnVoice || 'en-US-AriaNeural',
  })
  if (sentences.length > 1) {
    const lengths = sentences.map((s, i) => s.length + (i < sentences.length - 1 ? 1 : 0))
    q.set('lengths', lengths.join(','))
  }
  return `${base}/api/tts?${q}`
}

export function readOffsets(response: Response, count: number): number[] | null {
  if (count === 1) return [0]
  try {
    const offsets = JSON.parse(response.headers.get('X-Sentence-Offsets') ?? 'null')
    if (!Array.isArray(offsets) || offsets.length !== count) return null
    return offsets.every((v, i) => Number.isFinite(v) && v >= 0 && (!i || v > offsets[i - 1]))
      ? offsets : null
  } catch {
    return null
  }
}
