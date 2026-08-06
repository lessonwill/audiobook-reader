/**
 * 在 Node 里验证 worker/edge-tts.ts 的协议实现，避免把没验证过的代码推上 Worker。
 * Worker 用 fetch + Upgrade 建 WebSocket，这里用 ws 库并支持代理，
 * 但走的是同一份协议代码（Socket 接口注入）。
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { HttpsProxyAgent } from 'https-proxy-agent'
import WebSocket from 'ws'
import {
  buildWssUrl,
  generateSecMsGec,
  parseBinaryFrame,
  rateToPercent,
  synthesize,
  textFramePath,
  voiceListUrl,
  WSS_HEADERS,
  type Socket,
} from '../worker/edge-tts'

const PROXY = process.env.PROXY ?? 'http://127.0.0.1:3128'
const OUT = process.env.OUT ?? '/tmp/edge-tts-check.mp3'

let failures = 0
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures++
}

/* ---------------------------------------------- 纯函数层 */
console.log('\n[协议构造]')
{
  check('语速换算', rateToPercent(1) === '+0%' && rateToPercent(1.5) === '+50%' && rateToPercent(0.75) === '-25%')
  check('文本帧取 Path', textFramePath('X-RequestId:abc\r\nPath:turn.end\r\n\r\n') === 'turn.end')

  // 构造一个二进制帧：2 字节头长 + 头部 + 音频
  const header = 'Path:audio\r\n'
  const head = new TextEncoder().encode(header)
  const buf = new Uint8Array(2 + head.length + 3)
  new DataView(buf.buffer).setUint16(0, head.length, false)
  buf.set(head, 2)
  buf.set([1, 2, 3], 2 + head.length)
  const parsed = await parseBinaryFrame(buf.buffer)
  check('二进制帧解析', parsed.path === 'audio' && parsed.audio.length === 3)

  // workerd 给的是 Blob，必须一并支持，否则线上收不到音频
  const viaBlob = await parseBinaryFrame(new Blob([buf]))
  check('Blob 形式的二进制帧同样能解析', viaBlob.path === 'audio' && viaBlob.audio.length === 3)
}

/* ---------------------------------------------- 令牌与 Python 实现交叉验证 */
console.log('\n[Sec-MS-GEC 令牌]')
{
  const nowMs = Date.now()
  const mine = await generateSecMsGec(nowMs)
  const theirs = execFileSync('python3', [
    '-c',
    'import sys,edge_tts.drm as d;print(d.DRM.generate_sec_ms_gec())',
  ])
    .toString()
    .trim()
  check('与 edge-tts 官方实现一致', mine === theirs, `${mine.slice(0, 16)}… vs ${theirs.slice(0, 16)}…`)
  check('令牌为 64 位大写十六进制', /^[0-9A-F]{64}$/.test(mine))

  // 同一个 5 分钟窗口内令牌必须稳定，否则缓存和重试都会乱
  const t0 = await generateSecMsGec(1770000000_000)
  const t1 = await generateSecMsGec(1770000000_000 + 60_000)
  check('5 分钟窗口内令牌稳定', t0 === t1)
}

/* ---------------------------------------------- 音色列表 */
console.log('\n[音色列表]')
{
  const res = await fetch(voiceListUrl(), {
    headers: { ...WSS_HEADERS, 'Sec-MS-GEC': await generateSecMsGec(), 'Sec-MS-GEC-Version': '1-143.0.3650.75' },
    // @ts-expect-error Node 专有：走代理
    dispatcher: undefined,
  }).catch((e) => e as Error)
  if (res instanceof Error) {
    check('拉取音色列表', false, res.message)
  } else {
    const list = (await res.json()) as { ShortName: string; Locale: string }[]
    const zh = list.filter((v) => v.Locale.startsWith('zh-CN'))
    check('拉到音色列表', list.length > 100, `${list.length} 个`)
    check('含中文音色', zh.length >= 5, zh.map((v) => v.ShortName).slice(0, 4).join(', '))
  }
}

/* ---------------------------------------------- 真实合成 */
console.log('\n[真实合成]')
{
  const url = await buildWssUrl()
  const ws = new WebSocket(url, {
    headers: WSS_HEADERS,
    agent: PROXY ? new HttpsProxyAgent(PROXY) : undefined,
  })

  const socket: Socket = {
    send: (d) => ws.send(d),
    close: () => ws.close(),
    onMessage: (cb) =>
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary) {
          cb(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer)
        } else {
          cb(data.toString('utf8'))
        }
      }),
    onClose: (cb) => ws.on('close', cb),
    onError: (cb) => ws.on('error', cb),
  }

  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  check('WebSocket 握手成功', true)

  // 中英混排：两段共用一条连接，验证连接复用
  const audio = await synthesize(
    socket,
    [
      { text: '这是一段中文测试，', voice: 'zh-CN-XiaoxiaoNeural' },
      { text: 'and this part is English.', voice: 'en-US-AriaNeural' },
    ],
    { rate: 1, pitch: 1, volume: 1 },
  )

  writeFileSync(OUT, audio)
  check('拿到音频数据', audio.length > 5000, `${(audio.length / 1024).toFixed(1)} KB`)
  // MP3 帧同步字：0xFF 后 3 位为 1，或带 ID3 头
  const isMp3 =
    (audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0) ||
    (audio[0] === 0x49 && audio[1] === 0x44 && audio[2] === 0x33)
  check('确实是 MP3', isMp3, `头部 ${audio[0].toString(16)} ${audio[1].toString(16)}`)

  // 用 ffprobe 验时长，确认两段都合成了而不是只有一段
  try {
    const dur = execFileSync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', OUT,
    ])
      .toString()
      .trim()
    check('时长合理（两段都在）', Number(dur) > 2.5, `${Number(dur).toFixed(2)}s`)
  } catch {
    console.log('  --   ffprobe 不可用，跳过时长检查')
  }
}

console.log(failures === 0 ? '\nedge-tts 协议实现验证通过 ✅' : `\n${failures} 项失败 ❌`)
process.exit(failures === 0 ? 0 : 1)
