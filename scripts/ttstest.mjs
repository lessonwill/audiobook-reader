/* 用打桩的 speechSynthesis 验证朗读状态机：自动推进、中英切换、暂停/继续、连读下一章 */
import puppeteer from 'puppeteer-core'
import { fileURLToPath } from 'node:url'

const URL_BASE = process.env.APP_URL ?? 'http://localhost:5180/'
const EPUB = fileURLToPath(new URL('../fixtures/测试书.epub', import.meta.url))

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
page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`))

/* 每句 80ms 念完的假引擎，行为对齐真实 API 的关键点：
   speak 异步回调、cancel 打断、pause/resume 挂起 */
await page.evaluateOnNewDocument(() => {
  const voices = [
    { voiceURI: 'v-zh', name: 'Fake Chinese', lang: 'zh-CN', localService: true, default: true },
    { voiceURI: 'v-en', name: 'Fake English', lang: 'en-US', localService: true, default: false },
  ]
  const pending = new Set()
  let paused = false
  window.__spoken = []
  const fire = (u) => {
    u.__timer = setTimeout(() => {
      if (u.__dead) return
      pending.delete(u)
      u.onend?.()
    }, 80)
  }
  const fake = {
    get speaking() {
      return pending.size > 0
    },
    get paused() {
      return paused
    },
    getVoices: () => voices,
    speak(u) {
      window.__spoken.push({
        text: u.text,
        lang: u.lang,
        voice: u.voice?.voiceURI ?? null,
        rate: u.rate,
      })
      pending.add(u)
      if (!paused) fire(u)
    },
    cancel() {
      for (const u of pending) {
        u.__dead = true
        clearTimeout(u.__timer)
      }
      pending.clear()
      paused = false
    },
    pause() {
      paused = true
      for (const u of pending) clearTimeout(u.__timer)
    },
    resume() {
      if (!paused) return
      paused = false
      for (const u of pending) fire(u)
    },
    addEventListener() {},
    removeEventListener() {},
  }
  // speechSynthesis 是 window 上的只读访问器，只能用 defineProperty 覆盖
  Object.defineProperty(window, 'speechSynthesis', { value: fake, configurable: true })
  window.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text
      this.lang = ''
      this.rate = 1
      this.pitch = 1
      this.volume = 1
      this.voice = null
    }
  }
})

const spokenReal = () =>
  page.evaluate(() => window.__spoken.filter((s) => s.text.trim().length > 0))
const curIdx = () =>
  page.$eval('.sent.current', (e) => Number(e.dataset.si)).catch(() => -1)
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

try {
  await page.goto(URL_BASE, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.library')
  const input = await page.waitForSelector('input[type=file]')
  await input.uploadFile(EPUB)
  await page.waitForSelector('.reader', { timeout: 15000 })

  /* ------------------------------------------ 自动推进 */
  await page.click('.play-btn')
  await page.waitForFunction(
    () => Number(document.querySelector('.sent.current')?.dataset.si) >= 3,
    { timeout: 8000 },
  )
  check('播放后逐句自动推进', (await curIdx()) >= 3)

  /* ------------------------------------------ 中英混排换音色 */
  // 混排那句在第 5 句，等它被念到
  await page.waitForFunction(() => window.__spoken.some((s) => s.voice === 'v-en'), {
    timeout: 10000,
  })
  const spoken = await spokenReal()
  check('每句都送进了合成器', spoken.length >= 5, `${spoken.length} 段`)
  const zhSeg = spoken.find((s) => s.voice === 'v-zh')
  const enSeg = spoken.find((s) => s.voice === 'v-en')
  check('中文段用中文音色', !!zhSeg, zhSeg?.text ?? '无')
  check('英文段用英文音色', !!enSeg, enSeg?.text ?? '无')
  check(
    '同一句被按语种拆开朗读',
    spoken.some((s) => s.voice === 'v-en' && /[A-Za-z]/.test(s.text) && !/[一-鿿]/.test(s.text)),
    enSeg?.text ?? '',
  )

  /* ------------------------------------------ 暂停 / 继续 */
  await page.click('.play-btn')
  await wait(300)
  const n1 = (await spokenReal()).length
  const idx1 = await curIdx()
  await wait(600)
  const n2 = (await spokenReal()).length
  check('暂停后不再朗读新内容', n1 === n2, `${n1} → ${n2}`)
  check('暂停后高亮停在原句', (await curIdx()) === idx1)
  check('按钮切回播放态', (await page.$eval('.play-btn', (e) => e.dataset.playing)) === '0')

  await page.click('.play-btn')
  await page.waitForFunction(
    (base) => Number(document.querySelector('.sent.current')?.dataset.si) > base,
    { timeout: 8000 },
    idx1,
  )
  check('继续后从原位接着读', (await curIdx()) > idx1)

  /* ------------------------------------------ 语速改变即时生效 */
  await page.click('button[title="语速"]')
  await page.waitForSelector('.pop-menu')
  await page.$$eval('.pop-menu .menu-item', (els) => {
    els.find((e) => e.textContent === '1.5x').click()
  })
  await wait(900)
  const last = (await spokenReal()).at(-1)
  check('新语速应用到后续朗读', Math.abs(last.rate - 1.5) < 0.01, String(last.rate))

  /* 每句只念 80ms，播放中做断言会跑过头，先停下来再摆状态 */
  const pauseIfPlaying = async () => {
    if ((await page.$eval('.play-btn', (e) => e.dataset.playing)) === '1') {
      await page.click('.play-btn')
    }
    await wait(200)
  }
  const gotoChapter = async (i) => {
    await pauseIfPlaying()
    await page.$$eval('.toc-item', (els, n) => els[n].click(), i)
    await wait(400)
  }

  /* ------------------------------------------ 读完自动进入下一章 */
  await gotoChapter(0)
  await page.$$eval('.sent', (els) => els[els.length - 1].click())
  await page.click('.play-btn')
  await page.waitForFunction(
    () => document.querySelector('.now-title')?.textContent.includes('第二章'),
    { timeout: 15000 },
  )
  check('本章读完自动连读下一章', true)
  check('进入新章后仍在播放', (await page.$eval('.play-btn', (e) => e.dataset.playing)) === '1')

  /* ------------------------------------------ 定时：读完本章即停 */
  await gotoChapter(1)
  await page.click('button[title="定时关闭"]')
  await page.waitForSelector('.pop-menu')
  await page.$$eval('.pop-menu .menu-item', (els) => {
    els.find((e) => e.textContent === '读完本章').click()
  })
  await page.$$eval('.sent', (els) => els[els.length - 1].click())
  await page.click('.play-btn')
  await page.waitForFunction(
    () => document.querySelector('.play-btn')?.dataset.playing === '0',
    { timeout: 15000 },
  )
  const chapterNow = await page.$eval('.now-title', (e) => e.textContent)
  check('“读完本章”到章末停止', chapterNow.includes('第二章'), chapterNow)
  check(
    '定时触发后自动复位为不定时',
    (await page.$eval('button[title="定时关闭"]', (e) => e.textContent)) === '定时',
  )

  check('控制台无报错', logs.length === 0, logs.join(' | '))
} catch (e) {
  check(`执行中断：${e.message}`, false)
  console.log(logs.slice(-10).join('\n'))
} finally {
  await browser.close()
}

console.log(failures === 0 ? '\n朗读状态机测试全部通过 ✅' : `\n${failures} 项失败 ❌`)
process.exit(failures === 0 ? 0 : 1)
