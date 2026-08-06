/* 端到端：前端切到云端引擎 → 请求 Worker → 真实 MP3 播放 → 逐句推进 */
import puppeteer from 'puppeteer-core'
import { fileURLToPath } from 'node:url'

const URL_BASE = process.env.APP_URL ?? 'http://127.0.0.1:8788/'
const EPUB = fileURLToPath(new URL('../fixtures/测试书.epub', import.meta.url))

let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures++
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: [
    '--no-sandbox',
    process.env.PROXY ? `--proxy-server=${process.env.PROXY}` : '--no-proxy-server',
    '--disable-dev-shm-usage',
    // 本机 DNS 尚未刷新时，用 HOST_MAP="域名 IP" 直接指到真实地址
    ...(process.env.HOST_MAP ? [`--host-resolver-rules=MAP ${process.env.HOST_MAP}`] : []),
    // 无头环境没有声卡，用假设备让 <audio> 能真正播放
    '--autoplay-policy=no-user-gesture-required',
    '--use-fake-device-for-media-stream',
    '--mute-audio',
  ],
})
const page = await browser.newPage()
await page.setViewport({ width: 1280, height: 860 })
const logs = []
page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`))

// 记录所有 /api/tts 请求，验证预取和缓存行为
const ttsCalls = []
page.on('response', (res) => {
  const u = res.url()
  if (u.includes('/api/tts')) {
    ttsCalls.push({
      status: res.status(),
      type: res.headers()['content-type'],
      cache: res.headers()['x-cache'],
      fromCache: res.fromCache(),
      text: decodeURIComponent(new URL(u).searchParams.get('text') ?? ''),
    })
  }
})

const curIdx = () =>
  page.$eval('.sent.current', (e) => Number(e.dataset.si)).catch(() => -1)

try {
  await page.goto(URL_BASE, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.library')
  const input = await page.waitForSelector('input[type=file]')
  await input.uploadFile(EPUB)
  await page.waitForSelector('.reader', { timeout: 15000 })

  /* ---------------------------------------- 切到云端引擎 */
  await page.click('button[title="音色与外观"]')
  await page.waitForSelector('.settings')
  await page.$$eval('.seg button', (els) => {
    els.find((e) => e.textContent === '云端神经音色').click()
  })
  check('切换到云端引擎', true)

  // 音色列表应从 /api/voices 拉到
  await page.waitForFunction(
    () => {
      const sel = document.querySelectorAll('.settings select')
      return sel.length >= 2 && sel[0].options.length > 3
    },
    { timeout: 20000 },
  )
  const voiceCount = await page.$$eval(
    '.settings select',
    (els) => els[0].options.length,
  )
  check('拉到云端中文音色列表', voiceCount >= 5, `${voiceCount} 个`)

  const defaultVoice = await page.$eval('.settings select', (e) => e.value)
  check('默认中文音色已选中', defaultVoice.startsWith('zh-CN-'), defaultVoice)

  await page.click('.settings-head .icon-btn')
  await page.waitForFunction(() => !document.querySelector('.settings'))

  /* ---------------------------------------- 真实播放 */
  await page.click('.play-btn')
  await page.waitForFunction(
    () => Number(document.querySelector('.sent.current')?.dataset.si) >= 1,
    { timeout: 60000 },
  )
  check('云端音频播放并自动推进到下一句', (await curIdx()) >= 1)

  const ok = ttsCalls.filter((c) => c.status === 200 && c.type === 'audio/mpeg')
  check('Worker 返回的是 MP3', ok.length >= 2, `${ok.length} 个成功请求`)

  // 播第 N 句时应已经在预取第 N+1 句
  await wait(1500) // 等预取的请求落地
  const distinct = new Set(ttsCalls.filter((c) => c.status === 200).map((c) => c.text))
  check('预取了后续句子', distinct.size >= (await curIdx()) + 2, `请求了 ${distinct.size} 句`)

  // 音频真的在走时间轴，而不是卡在 0
  const playing = await page.evaluate(() => {
    const a = document.querySelector('audio[data-role=cloud-tts]')
    return a ? { t: a.currentTime, paused: a.paused, rate: a.playbackRate } : null
  })
  check('音频元素在播放中', !!playing && !playing.paused, JSON.stringify(playing))

  /* ---------------------------------------- 变速走 playbackRate */
  await page.click('button[title="语速"]')
  await page.waitForSelector('.pop-menu')
  await page.$$eval('.pop-menu .menu-item', (els) => {
    els.find((e) => e.textContent === '1.5x').click()
  })
  await wait(1200)
  const rate = await page.evaluate(() => document.querySelector('audio[data-role=cloud-tts]')?.playbackRate)
  check('变速通过 playbackRate 生效', Math.abs((rate ?? 0) - 1.5) < 0.01, String(rate))

  /* ---------------------------------------- 暂停 / 继续 */
  await page.click('.play-btn')
  await wait(400)
  const paused = await page.evaluate(() => document.querySelector('audio[data-role=cloud-tts]')?.paused)
  check('暂停会暂停音频', paused === true)
  const idxAtPause = await curIdx()

  await page.click('.play-btn')
  await wait(600)
  const resumed = await page.evaluate(() => document.querySelector('audio[data-role=cloud-tts]')?.paused)
  check('继续会恢复播放', resumed === false)
  check('继续后没有跳句', (await curIdx()) >= idxAtPause)

  /* ---------------------------------------- 缓存复用 */
  const before = ttsCalls.length
  await page.$$eval('.sent', (els) => els[0].click())
  await wait(2500)
  const replay = ttsCalls.slice(before).find((c) => c.status === 200)
  // 命中浏览器缓存时，回放的响应头仍是当初那次 MISS，要看 fromCache
  check(
    '重听已读过的句子不再重新合成',
    !replay || replay.fromCache || replay.cache === 'HIT',
    replay ? `fromCache=${replay.fromCache} X-Cache=${replay.cache}` : '未发请求',
  )

  /* ---------------------------------------- 切回系统音色不出错 */
  await page.click('.play-btn')
  await page.click('button[title="音色与外观"]')
  await page.waitForSelector('.settings')
  await page.$$eval('.seg button', (els) => {
    els.find((e) => e.textContent === '系统自带').click()
  })
  await wait(500)
  const stopped = await page.evaluate(() => document.querySelector('audio[data-role=cloud-tts]')?.paused)
  check('切回系统音色会停掉云端音频', stopped !== false)

  check('控制台无报错', logs.length === 0, logs.join(' | '))
} catch (e) {
  check(`执行中断：${e.message}`, false)
  console.log('最近的 TTS 请求：', JSON.stringify(ttsCalls.slice(-5), null, 1))
  console.log(logs.slice(-10).join('\n'))
} finally {
  await browser.close()
}

console.log(failures === 0 ? '\n云端朗读端到端测试通过 ✅' : `\n${failures} 项失败 ❌`)
process.exit(failures === 0 ? 0 : 1)
