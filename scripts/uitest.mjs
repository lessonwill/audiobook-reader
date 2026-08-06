/* 无头 Chrome 冒烟测试：导入 → 阅读 → 跳转 → 进度持久化 */
import puppeteer from 'puppeteer-core'
import { fileURLToPath } from 'node:url'

const URL_BASE = process.env.APP_URL ?? 'http://localhost:5180/'
const EPUB = fileURLToPath(new URL('../fixtures/测试书.epub', import.meta.url))
const TXT = fileURLToPath(new URL('../fixtures/山海小记-gbk.txt', import.meta.url))

let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures++
}

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: [
    '--no-sandbox',
    process.env.PROXY ? `--proxy-server=${process.env.PROXY}` : '--no-proxy-server',
    '--disable-dev-shm-usage',
    // 本机 DNS 尚未刷新时，用 HOST_MAP="域名 IP" 直接指到真实地址
    ...(process.env.HOST_MAP ? [`--host-resolver-rules=MAP ${process.env.HOST_MAP}`] : []),
  ],
})

const page = await browser.newPage()
await page.setViewport({ width: 1280, height: 860 })
const logs = []
page.on('console', (m) => logs.push(`${m.type()}: ${m.text()}`))
page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`))

async function upload(file) {
  const input = await page.waitForSelector('input[type=file]')
  await input.uploadFile(file)
}

try {
  /* ---------------------------------------------- 导入 EPUB */
  await page.goto(URL_BASE, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.library')
  check('书架加载', true)

  await upload(EPUB)
  await page.waitForSelector('.reader', { timeout: 15000 })
  check('导入后自动进入阅读页', true)

  const title = await page.$eval('.now-title', (e) => e.textContent.trim())
  check('章节标题正确', title === '第一章 混合朗读', title)

  const sentCount = await page.$$eval('.sent', (els) => els.length)
  check('正文按句渲染', sentCount >= 8, `${sentCount} 个句子 span`)

  const imgOk = await page.$eval('.ch-img', (e) => e.src.startsWith('blob:') && e.complete)
  check('EPUB 插图渲染出来', imgOk)

  const tocCount = await page.$$eval('.toc-item', (els) => els.length)
  check('目录条目数', tocCount === 3, String(tocCount))

  /* ---------------------------------------------- 句子跳转与高亮 */
  const curIdx = () =>
    page.$eval('.sent.current', (e) => Number(e.dataset.si)).catch(() => -1)

  check('初始高亮第 0 句', (await curIdx()) === 0)

  await page.click('button[title^="下一句"]')
  await page.waitForFunction(
    () => document.querySelector('.sent.current')?.dataset.si === '1',
    { timeout: 3000 },
  )
  check('下一句推进高亮', (await curIdx()) === 1)

  await page.click('button[title^="上一句"]')
  check('上一句回退高亮', (await curIdx()) === 0)

  // 点击正文里的某一句应直接定位过去
  await page.$$eval('.sent', (els) => els[5].click())
  check('点击句子跳转', (await curIdx()) === 5)

  const barText = await page.$eval('.now-sub', (e) => e.textContent)
  check('播放条句号同步', barText.includes('第 6 /'), barText)

  /* ---------------------------------------------- 章节跳转 */
  await page.$$eval('.toc-item', (els) => els[2].click())
  await page.waitForFunction(
    () => document.querySelector('.now-title')?.textContent.includes('第三章'),
    { timeout: 5000 },
  )
  check('目录跳转到第三章', true)

  /* ---------------------------------------------- 定时器菜单 */
  await page.click('button[title="定时关闭"]')
  await page.waitForSelector('.pop-menu')
  const sleepItems = await page.$$eval('.pop-menu .menu-item', (e) => e.length)
  check('定时关闭菜单', sleepItems === 6, String(sleepItems))
  await page.keyboard.press('Escape')

  /* ---------------------------------------------- 进度持久化 */
  await page.$$eval('.sent', (els) => els[2].click())
  await new Promise((r) => setTimeout(r, 1200)) // 等节流写入 IndexedDB
  await page.reload({ waitUntil: 'networkidle2' })
  await page.waitForSelector('.library')
  check('刷新后回到书架', true)

  const pct = await page.$eval('.badge', (e) => e.textContent)
  check('书架显示阅读进度', /%$/.test(pct), pct)

  await page.click('.card-cover')
  await page.waitForSelector('.reader')
  await page.waitForFunction(
    () => document.querySelector('.now-title')?.textContent.includes('第三章'),
    { timeout: 5000 },
  )
  const restored = await curIdx()
  check('重开书恢复到上次朗读句', restored === 2, String(restored))

  /* ---------------------------------------------- TXT 导入 */
  await page.click('.side-book .btn')
  await page.waitForSelector('.library')
  await upload(TXT)
  await page.waitForSelector('.reader', { timeout: 15000 })
  const txtTitle = await page.$eval('.now-title', (e) => e.textContent.trim())
  check('GBK TXT 导入并正确解码', txtTitle === '第一章 开端', txtTitle)

  await page.click('.side-book .btn')
  await page.waitForSelector('.library')
  const cards = await page.$$eval('.card', (e) => e.length)
  check('书架里有两本书', cards === 2, String(cards))

  /* ---------------------------------------------- 设置面板 */
  await page.click('.lib-actions .btn.ghost')
  await page.waitForSelector('.settings')
  const rows = await page.$$eval('.set-row', (e) => e.length)
  check('设置项渲染', rows >= 10, String(rows))

  /* ---------------------------------------------- 移动端布局 */
  await page.keyboard.press('Escape')
  await page.click('.scrim')
  await page.setViewport({ width: 390, height: 780 })
  await page.click('.card-cover')
  await page.waitForSelector('.reader')
  const drawerHidden = await page.$eval(
    '.sidebar',
    (e) => getComputedStyle(e).transform !== 'none',
  )
  check('窄屏下目录收成抽屉', drawerHidden)

  // 播放条一旦挤不下就会把整页撑出横向滚动，正文被切掉
  for (const w of [390, 360, 320]) {
    await page.setViewport({ width: w, height: 780 })
    await new Promise((r) => setTimeout(r, 250))
    const over = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    check(`${w}px 宽无横向溢出`, over <= 0, `溢出 ${over}px`)
  }
  await page.setViewport({ width: 390, height: 780 })

  await page.click('button[title="目录"]')
  await new Promise((r) => setTimeout(r, 400))
  const drawerOpen = await page.$eval('.sidebar', (e) => e.classList.contains('open'))
  check('点击 ☰ 打开目录抽屉', drawerOpen)
  // 抽屉关闭有 0.25s 过渡，且它的 z-index 高于播放条，动画没走完会盖住菜单。
  // 死等固定毫秒会抖，直接等它真正滑出视口。
  await page.keyboard.press('Escape')
  await page.waitForFunction(
    () => document.querySelector('.sidebar').getBoundingClientRect().right <= 0,
    { timeout: 3000 },
  )

  // 最窄的屏幕最容易出问题，菜单检查放在 320px 做
  await page.setViewport({ width: 320, height: 720 })
  await new Promise((r) => setTimeout(r, 300))

  // 弹出菜单向上展开，容易被播放条的 overflow 裁掉，或超出屏幕右缘
  for (const [name, title] of [
    ['语速', '语速'],
    ['定时关闭', '定时关闭'],
  ]) {
    await page.click(`button[title="${title}"]`)
    await page.waitForSelector('.pop-menu', { timeout: 3000 })
    await new Promise((r) => setTimeout(r, 200))
    const m = await page.$eval('.pop-menu', (el) => {
      const r = el.getBoundingClientRect()
      const item = el.querySelector('.menu-item')
      const ir = item.getBoundingClientRect()
      // 菜单项中心点上真正命中的是谁？被裁剪的话会命中别的元素
      const hit = document.elementFromPoint(ir.left + ir.width / 2, ir.top + ir.height / 2)
      return {
        inViewport: r.left >= 0 && r.right <= innerWidth && r.top >= 0,
        clickable: !!hit && (hit === item || item.contains(hit) || el.contains(hit)),
        rect: `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`,
        vw: innerWidth,
        // 失败时要一眼看出是谁挡住了
        hit: hit ? `${hit.tagName}.${hit.className}` : 'null',
      }
    })
    check(`窄屏「${name}」菜单未超出屏幕`, m.inViewport, `${m.rect} 视口宽${m.vw}`)
    check(`窄屏「${name}」菜单可点击（未被裁剪）`, m.clickable, `命中 ${m.hit}`)
    await page.keyboard.press('Escape')
    await new Promise((r) => setTimeout(r, 200))
  }

  /* -------------------------------- PWA：只有 HTTPS 站点才注册 Service Worker */
  if (URL_BASE.startsWith('https://')) {
    await page.setViewport({ width: 1280, height: 860 })
    await page.reload({ waitUntil: 'networkidle2' })
    const sw = await page.evaluate(async () => {
      const regs = await navigator.serviceWorker.getRegistrations()
      return { count: regs.length, active: regs.some((r) => !!r.active) }
    })
    check('Service Worker 已注册并激活', sw.count > 0 && sw.active, JSON.stringify(sw))

    const manifest = await page.evaluate(async () => {
      const href = document.querySelector('link[rel=manifest]')?.href
      if (!href) return null
      const m = await (await fetch(href)).json()
      return { name: m.name, icons: m.icons?.length ?? 0, display: m.display }
    })
    check(
      'manifest 可用且含图标',
      !!manifest && manifest.icons >= 2 && manifest.display === 'standalone',
      JSON.stringify(manifest),
    )

    // 断网后应该还能从缓存把壳拉起来
    await page.setOfflineMode(true)
    await page.reload({ waitUntil: 'domcontentloaded' })
    const offlineOk = await page
      .waitForSelector('.library', { timeout: 8000 })
      .then(() => true)
      .catch(() => false)
    const offlineBooks = offlineOk ? await page.$$eval('.card', (e) => e.length) : -1
    await page.setOfflineMode(false)
    check('断网后仍能打开', offlineOk)
    check('断网后书架里的书还在', offlineBooks === 2, String(offlineBooks))
  }

  // 离线测试是主动断网的，由此产生的加载失败属于预期，不算报错
  const errors = logs
    .filter((l) => l.startsWith('pageerror') || l.startsWith('error:'))
    .filter((l) => !l.includes('ERR_INTERNET_DISCONNECTED'))
  check('控制台无报错', errors.length === 0, errors.join(' | '))
} catch (e) {
  check(`执行中断：${e.message}`, false)
  console.log(logs.slice(-15).join('\n'))
} finally {
  await browser.close()
}

console.log(failures === 0 ? '\nUI 冒烟测试全部通过 ✅' : `\n${failures} 项失败 ❌`)
process.exit(failures === 0 ? 0 : 1)
