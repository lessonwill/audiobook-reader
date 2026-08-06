/* 生成测试用的 EPUB / TXT，供 selftest 和浏览器冒烟测试使用 */
import JSZip from 'jszip'
import { writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const OUT = new URL('../fixtures/', import.meta.url)
mkdirSync(OUT, { recursive: true })

const chapters = [
  {
    id: 'c1',
    title: '第一章 混合朗读',
    body: `<h1>第一章 混合朗读</h1>
      <p>这是第一段。她说："今天天气不错。"然后走开了。</p>
      <p>下一句混了英文：我们用 Web Speech API 做朗读，效果 not bad。</p>
      <p>Dr. Smith arrived at 3.14 p.m. He said hello. Then he left.</p>
      <blockquote>引用的一句话。</blockquote>
      <p><img src="images/pic.png" alt="插图"/></p>`,
  },
  {
    id: 'c2',
    title: '第二章 长句与列表',
    body: `<h1>第二章 长句与列表</h1>
      <p>${'很长的一句话没有任何句号只有逗号，'.repeat(12)}结束了。</p>
      <ul><li>列表项一。</li><li>列表项二。</li></ul>
      <p>换行测试<br/>第二行内容。</p>`,
  },
  {
    id: 'c3',
    title: '第三章 收尾',
    body: `<h1>第三章 收尾</h1><p>最后一章的正文。全书到此结束！</p>`,
  },
]

const zip = new JSZip()
zip.file('mimetype', 'application/epub+zip')
zip.file(
  'META-INF/container.xml',
  `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
    <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
  </container>`,
)

// 一张 1x1 的 PNG，够验证图片链路
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
zip.file('OEBPS/images/cover.png', png)
zip.file('OEBPS/images/pic.png', png)

for (const c of chapters) {
  zip.file(
    `OEBPS/text/${c.id}.xhtml`,
    `<?xml version="1.0" encoding="utf-8"?>
     <html xmlns="http://www.w3.org/1999/xhtml"><head><title>${c.title}</title></head>
     <body>${c.body.replace(/images\//g, '../images/')}</body></html>`,
  )
}

zip.file(
  'OEBPS/nav.xhtml',
  `<?xml version="1.0" encoding="utf-8"?>
   <html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
   <body><nav epub:type="toc"><ol>
     ${chapters.map((c) => `<li><a href="text/${c.id}.xhtml">${c.title}</a></li>`).join('')}
   </ol></nav></body></html>`,
)

zip.file(
  'OEBPS/content.opf',
  `<?xml version="1.0" encoding="utf-8"?>
   <package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
     <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
       <dc:title>测试书 Test Book</dc:title>
       <dc:creator>张三</dc:creator>
       <dc:language>zh-CN</dc:language>
       <meta name="cover" content="cover-img"/>
     </metadata>
     <manifest>
       <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
       <item id="cover-img" href="images/cover.png" media-type="image/png"/>
       <item id="pic" href="images/pic.png" media-type="image/png"/>
       ${chapters
         .map(
           (c) =>
             `<item id="${c.id}" href="text/${c.id}.xhtml" media-type="application/xhtml+xml"/>`,
         )
         .join('')}
     </manifest>
     <spine>${chapters.map((c) => `<itemref idref="${c.id}"/>`).join('')}</spine>
   </package>`,
)

const buf = await zip.generateAsync({ type: 'nodebuffer' })
writeFileSync(new URL('测试书.epub', OUT), buf)

/* TXT：UTF-8 与 GBK 各一份，验证编码嗅探和章节识别 */
const txt = `《山海小记》李四

第一章 开端
村口的老槐树下坐着一个人。他抬头看了看天，说：“要下雨了。”
第二天，雨真的下了起来。

第二章 远行
他背上行囊，往南走了三百里。路上遇到一个叫 Tom 的旅人。
Tom said: "Nice to meet you." 两人结伴同行。

第三章 归来
三年后他回到村口，老槐树还在。
`
writeFileSync(new URL('山海小记.txt', OUT), txt, 'utf8')
execFileSync('python3', [
  '-c',
  `import sys;open(sys.argv[1],'wb').write(sys.argv[2].encode('gbk'))`,
  fileURLToPath(new URL('山海小记-gbk.txt', OUT)),
  txt,
])

console.log('fixtures written to', OUT.pathname)
