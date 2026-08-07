/* 双浏览器实例模拟两台设备：登录 → 各自读书 → 进度/书签在两端收敛 */
import puppeteer from 'puppeteer-core'
import { fileURLToPath } from 'node:url'

const URL_BASE = process.env.APP_URL ?? 'http://127.0.0.1:8796/'
const EPUB = fileURLToPath(new URL('../fixtures/测试书.epub', import.meta.url))
const USER = 'nathan'
const PASS = 'test-password-123'

// 注册是一次性的：误打生产就会把唯一账号占掉，且无法撤销
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(URL_BASE) && !process.env.ALLOW_REMOTE) {
  console.error(
    `拒绝对非本地地址运行：${URL_BASE}\n它会注册账号（注册只有一次机会）。确实要跑请设 ALLOW_REMOTE=1。`,
  )
  process.exit(1)
}

let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures++
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

async function newDevice(label) {
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    args: [
      '--no-sandbox',
      process.env.PROXY ? `--proxy-server=${process.env.PROXY}` : '--no-proxy-server',
      '--disable-dev-shm-usage',
      ...(process.env.HOST_MAP ? [`--host-resolver-rules=MAP ${process.env.HOST_MAP}`] : []),
    ],
  })
  const page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 860 })
  page.on('pageerror', (e) => console.log(`  [${label}] pageerror: ${e.message}`))
  await page.goto(URL_BASE, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.library')
  return { browser, page, label }
}

/** 打开设置 → 云端同步区填账号 */
async function signIn(page) {
  await page.click('.lib-actions .btn.ghost')
  await page.waitForSelector('.settings')
  await page.waitForFunction(
    () => !document.body.innerText.includes('正在检查登录状态'),
    { timeout: 10000 },
  )
  const inputs = await page.$$('.settings .set-input')
  await inputs[0].type(USER)
  await inputs[1].type(PASS)
  const label = await page.$eval('.settings .btn.primary.wide', (e) => e.textContent)
  await page.click('.settings .btn.primary.wide')
  // PBKDF2 60 万次 + 同步，给足时间
  await page.waitForFunction(
    () => document.body.innerText.includes('已登录'),
    { timeout: 60000 },
  )
  return label
}

const closeSettings = async (page) => {
  await page.click('.settings-head .icon-btn')
  await page.waitForFunction(() => !document.querySelector('.settings'))
}

/** 侧栏切回目录页；数完书签后停在书签页，直接找 .toc-item 会落空 */
const showToc = async (page) => {
  await page.evaluate(() => document.querySelectorAll('.side-tabs button')[0].click())
  await page.waitForSelector('.toc-item', { timeout: 5000 })
}

/** 切到书签页并返回条目数 */
const countMarks = async (page) => {
  await page.evaluate(() => document.querySelectorAll('.side-tabs button')[1].click())
  await new Promise((r) => setTimeout(r, 400))
  return page.$$eval('.mark', (e) => e.length)
}

const findSyncButton = () =>
  [...document.querySelectorAll('.settings button')].find(
    (b) => b.textContent.trim() === '立即同步',
  )

const syncNow = async (page) => {
  await page.click('.lib-actions .btn.ghost')
  await page.waitForSelector('.settings')
  // 账号区要先拉完登录状态按钮才会出现；不等就点会静默落空
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.settings button')].some(
        (b) => b.textContent.trim() === '立即同步',
      ),
    { timeout: 20000 },
  )
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll('.settings button')].find(
      (x) => x.textContent.trim() === '立即同步',
    )
    if (!b) return false
    b.click()
    return true
  })
  if (!clicked) throw new Error('没找到「立即同步」按钮')
  await wait(3500)
  await closeSettings(page)
}

const A = await newDevice('A')
const C = await newDevice('C')

try {
  /* ---------------------------------------------- 设备A：注册并导书 */
  const btnLabel = await signIn(A.page)
  check('设备A 完成登录/注册', true, btnLabel.trim())
  await closeSettings(A.page)

  const inputA = await A.page.$('input[type=file]')
  await inputA.uploadFile(EPUB)
  await A.page.waitForSelector('.reader', { timeout: 20000 })

  // 读到第三章某一句
  await A.page.$$eval('.toc-item', (els) => els[2].click())
  await A.page.waitForFunction(
    () => document.querySelector('.now-title')?.textContent.includes('第三章'),
    { timeout: 5000 },
  )
  await A.page.$$eval('.sent', (els) => els[1].click())
  // 加一个书签
  await A.page.click('button[title="加书签"]')
  await wait(1500)
  const aIdx = await A.page.$eval('.sent.current', (e) => Number(e.dataset.si))
  check('设备A 读到第三章并加了书签', aIdx === 1, `第 ${aIdx} 句`)

  await A.page.click('.side-book .btn') // 回书架
  await A.page.waitForSelector('.library')
  await syncNow(A.page)
  check('设备A 同步完成', true)

  /* ---------------------------------------------- 设备C：登录后导入同一本书 */
  await signIn(C.page)
  await closeSettings(C.page)
  const inputC = await C.page.$('input[type=file]')
  await inputC.uploadFile(EPUB)
  await C.page.waitForSelector('.reader', { timeout: 20000 })
  await C.page.click('.side-book .btn')
  await C.page.waitForSelector('.library')
  await syncNow(C.page)

  // 同一份文件 → 同一个内容哈希 → 进度应当被认领
  await C.page.click('.card-cover')
  await C.page.waitForSelector('.reader')
  await wait(2000)
  const cChapter = await C.page.$eval('.now-title', (e) => e.textContent)
  const cIdx = await C.page.$eval('.sent.current', (e) => Number(e.dataset.si))
  check('设备C 自动落在设备A 读到的章', cChapter.includes('第三章'), cChapter)
  check('设备C 自动落在设备A 读到的句', cIdx === 1, `第 ${cIdx} 句`)

  const cMarks = await countMarks(C.page)
  check('设备C 拿到了设备A 的书签', cMarks === 1, `${cMarks} 条`)

  /* ---------------------------------------------- 反向：C 继续读，A 应跟上 */
  await showToc(C.page)
  await C.page.$$eval('.toc-item', (els) => els[0].click())
  await C.page.waitForFunction(
    () => document.querySelector('.now-title')?.textContent.includes('第一章'),
    { timeout: 5000 },
  )
  await C.page.$$eval('.sent', (els) => els[4].click())
  await wait(1500)
  await C.page.click('.side-book .btn')
  await C.page.waitForSelector('.library')
  await syncNow(C.page)

  await A.page.reload({ waitUntil: 'networkidle2' })
  await A.page.waitForSelector('.library')
  await syncNow(A.page)
  await A.page.click('.card-cover')
  await A.page.waitForSelector('.reader')
  await wait(2000)
  const aChapter2 = await A.page.$eval('.now-title', (e) => e.textContent)
  const aIdx2 = await A.page.$eval('.sent.current', (e) => Number(e.dataset.si))
  check('设备A 跟上了设备C 的新进度', aChapter2.includes('第一章') && aIdx2 === 4, `${aChapter2} 第 ${aIdx2} 句`)

  /* ---------------------------------------------- 删书签也要同步 */
  const aMarks = await countMarks(A.page)
  if (aMarks !== 1) throw new Error(`设备A 上应有 1 个书签，实际 ${aMarks}`)
  await A.page.click('.mark-del')
  await wait(1500)
  await A.page.click('.side-book .btn')
  await A.page.waitForSelector('.library')
  await syncNow(A.page)

  await C.page.reload({ waitUntil: 'networkidle2' })
  await C.page.waitForSelector('.library')
  await syncNow(C.page)
  await C.page.click('.card-cover')
  await C.page.waitForSelector('.reader')
  await wait(1500)
  const cMarks2 = await countMarks(C.page)
  check('设备A 删的书签没在设备C 复活', cMarks2 === 0, `${cMarks2} 条`)

  /* ---------------------------------------------- 第二步：云端书籍文件 */
  console.log('\n[书籍云端存储]')
  const D = await newDevice('D')
  await signIn(D.page)
  await closeSettings(D.page)
  // D 是全新设备，一个文件都不导入
  await syncNow(D.page)

  const cloudCards = await D.page.$$eval('.cloud-cover', (e) => e.length)
  check('全新设备看到云端书目', cloudCards === 1, `${cloudCards} 本`)

  const cloudTitle = await D.page.$eval('.cloud-cover .cloud-title', (e) => e.textContent)
  check('云端书目显示书名', cloudTitle.includes('测试书'), cloudTitle)

  // 点一下就应该下载 → 本地解析 → 直接进阅读页
  await D.page.click('.cloud-cover')
  await D.page.waitForSelector('.reader', { timeout: 60000 })
  check('点击云端书直接下载并打开', true)

  await wait(2500)
  const dChapter = await D.page.$eval('.now-title', (e) => e.textContent)
  const dIdx = await D.page.$eval('.sent.current', (e) => Number(e.dataset.si))
  check('下载后落在正确的进度上', dChapter.includes('第一章') && dIdx === 4, `${dChapter} 第 ${dIdx} 句`)

  const dSentences = await D.page.$$eval('.sent', (e) => e.length)
  check('正文在本地解析成功', dSentences >= 8, `${dSentences} 句`)

  await D.page.click('.side-book .btn')
  await D.page.waitForSelector('.library')
  const localCards = await D.page.$$eval('.card-cover:not(.cloud-cover)', (e) => e.length)
  const stillCloud = await D.page.$$eval('.cloud-cover', (e) => e.length)
  check('下载后进入本地书架', localCards === 1, `${localCards} 本`)
  check('不再重复显示为云端书', stillCloud === 0, `${stillCloud} 本`)
  await D.browser.close()

  /* ---------------------------------------------- 未登录仍是纯本地 */
  const guest = await newDevice('guest')
  const hasLocalOnly = await guest.page.evaluate(() => !!document.querySelector('.empty'))
  check('未登录的新设备看不到任何书（纯本地）', hasLocalOnly)
  await guest.browser.close()
} catch (e) {
  check(`执行中断：${e.message}`, false)
} finally {
  await A.browser.close()
  await C.browser.close()
}

console.log(failures === 0 ? '\n跨设备同步测试通过 ✅' : `\n${failures} 项失败 ❌`)
process.exit(failures === 0 ? 0 : 1)
