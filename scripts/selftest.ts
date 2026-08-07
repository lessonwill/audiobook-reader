/* 在 Node 里用 jsdom 提供 DOM，跑通解析 + 分句 + 中英切分的真实链路 */
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><html><body></body></html>')
const g = globalThis as unknown as Record<string, unknown>
g.DOMParser = dom.window.DOMParser
g.Node = dom.window.Node
g.document = dom.window.document

const { parseEpub } = await import('../src/lib/epub')
const { parseTxt } = await import('../src/lib/txt')
const { splitSentences, splitLangRuns } = await import('../src/lib/segment')

let failures = 0
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures++
}

/* ------------------------------------------------ 分句 */
console.log('\n[分句]')
{
  const s = splitSentences('她说："今天天气不错。"然后走开了。')
  check('中文引号跟随句号', s.length === 2, JSON.stringify(s))

  const s2 = splitSentences('Dr. Smith arrived at 3.14 p.m. He said hello. Then he left.')
  check(
    '英文缩写/小数不误断',
    s2.length === 3,
    JSON.stringify(s2),
  )

  const long = '很长的一句话没有任何句号只有逗号，'.repeat(12) + '结束了。'
  const s3 = splitSentences(long)
  check('超长句被强制切分', s3.length > 1 && s3.every((x) => x.length <= 150), `${s3.length} 句`)

  const s4 = splitSentences('第一行\n第二行。')
  check('换行强制断句', s4.length === 2, JSON.stringify(s4))

  const s5 = splitSentences('  \n\n ')
  check('空白输入返回空数组', s5.length === 0)
}

/* ------------------------------------------------ 中英切分 */
console.log('\n[中英切分]')
{
  const r = splitLangRuns('我们用 Web Speech API 做朗读，效果 not bad。')
  check(
    '中英交替切成多段',
    r.length >= 3 && r.some((x) => x.lang === 'en') && r.some((x) => x.lang === 'zh'),
    JSON.stringify(r),
  )
  const r2 = splitLangRuns('纯中文的一句话。')
  check('纯中文只有一段', r2.length === 1 && r2[0].lang === 'zh')
  const r3 = splitLangRuns('This is pure English.')
  check('纯英文只有一段', r3.length === 1 && r3[0].lang === 'en')
  const r4 = splitLangRuns('他说 A 就是 A。')
  check('单字母不单独成段', r4.length === 1, JSON.stringify(r4))
  const joined = splitLangRuns('我们用 Web Speech API 做朗读，效果 not bad。')
    .map((x) => x.text)
    .join('')
  check('切分不丢字', joined === '我们用 Web Speech API 做朗读，效果 not bad。')
}

/* ------------------------------------------------ EPUB */
console.log('\n[EPUB]')
{
  const buf = readFileSync(new URL('../fixtures/测试书.epub', import.meta.url))
  const book = await parseEpub(new Blob([buf]))
  check('书名', book.title === '测试书 Test Book', book.title)
  check('作者', book.author === '张三', book.author)
  check('封面存在', !!book.cover && book.cover.size > 0)
  check('章节数', book.chapters.length === 3, String(book.chapters.length))
  check('目录标题来自 nav', book.chapters[0].title === '第一章 混合朗读', book.chapters[0].title)

  const b0 = book.chapters[0].blocks
  check('标题块被识别', b0[0].tag === 'h1', b0[0].tag)
  check('引用块被识别', b0.some((b) => b.tag === 'quote'))
  const img = b0.find((b) => b.tag === 'img')
  check('图片路径已解析为 zip 内路径', img?.src === 'OEBPS/images/pic.png', img?.src ?? 'none')

  // 句序号必须连续，高亮定位全靠它
  let expect = 0
  let contiguous = true
  for (const b of b0) {
    if (b.start !== expect) contiguous = false
    expect += b.sentences.length
  }
  check('块内句序号连续', contiguous)

  const b1 = book.chapters[1].blocks
  check('列表项被识别', b1.some((b) => b.tag === 'li'))
  check(
    '<br> 拆成两句',
    b1.some((b) => b.sentences.length === 2 && b.sentences[0] === '换行测试'),
  )
}

/* ------------------------------------------------ TXT */
console.log('\n[TXT]')
{
  for (const [name, file] of [
    ['UTF-8', '山海小记.txt'],
    ['GBK', '山海小记-gbk.txt'],
  ] as const) {
    const buf = readFileSync(new URL(`../fixtures/${file}`, import.meta.url))
    const book = await parseTxt(new Blob([buf]), file)
    check(`${name} 书名`, book.title === '山海小记', book.title)
    check(`${name} 作者`, book.author === '李四', book.author)
    check(`${name} 章节切分`, book.chapters.length === 3, String(book.chapters.length))
    check(
      `${name} 章节标题`,
      book.chapters[0].title === '第一章 开端',
      book.chapters[0].title,
    )
    check(
      `${name} 正文无乱码`,
      !JSON.stringify(book.chapters[0].blocks).includes('�'),
    )
    check(
      `${name} 章标题成为首块`,
      book.chapters[0].blocks[0].tag === 'h2' &&
        book.chapters[0].blocks[0].sentences.join('') === '第一章 开端',
      book.chapters[0].blocks[0].sentences.join(''),
    )
  }
}

/* ------------------------------------------------ 进度重定位 */
console.log('\n[分句规则变化后的进度重定位]')
{
  const { relocate } = await import('../src/lib/cloudMerge')
  const sentences = ['第一句。', '第二句。', '第三句。', '第四句。', '第五句。']

  check('位置没变时原样返回', relocate(sentences, 2, '第三句') === 2)
  // 分句规则变化导致整体前移/后移
  check('句子前移后能找回', relocate(sentences, 4, '第三句') === 2)
  check('句子后移后能找回', relocate(sentences, 0, '第四句') === 3)
  check('锚点找不到时不越界', relocate(sentences, 99, '不存在的句子') === 4)
  check('空章节不炸', relocate([], 5, '任意') === 0)
  check('无锚点时退化为原序号', relocate(sentences, 3, '') === 3)
}

/* ------------------------------------------------ 合并规则 */
console.log('\n[同步合并]')
{
  const { mergeBookmarks, mergeSettings } = await import('../src/lib/cloudMerge')

  const s = mergeSettings({ data: { a: 1 }, updatedAt: 100 }, { data: { a: 2 }, updatedAt: 200 })
  check('设置取较新的', s?.data.a === 2)
  const s2 = mergeSettings({ data: { a: 1 }, updatedAt: 300 }, { data: { a: 2 }, updatedAt: 200 })
  check('较旧的设置不覆盖', s2?.data.a === 1)

  const mk = (id: string, createdAt: number, deletedAt?: number) => ({
    id, chapterIndex: 0, chapterTitle: '', sentenceIndex: 0, text: id, createdAt, deletedAt,
  })
  const merged = mergeBookmarks([mk('a', 1), mk('b', 2)], [mk('b', 2), mk('c', 3)])
  check('书签取并集且不重复', merged.length === 3, merged.map((m) => m.id).join(','))

  const withTomb = mergeBookmarks([mk('a', 1, 5)], [mk('a', 1)])
  check('墓碑不会被未删版本盖掉', !!withTomb[0].deletedAt)

  const revived = mergeBookmarks([mk('a', 1, 5)], [mk('a', 9)])
  check('删除后重新添加（更晚）能复活', !revived[0].deletedAt, JSON.stringify(revived[0]))
}

console.log(failures === 0 ? '\n全部通过 ✅' : `\n${failures} 项失败 ❌`)
process.exit(failures === 0 ? 0 : 1)
