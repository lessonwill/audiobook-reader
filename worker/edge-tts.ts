/**
 * Edge 朗读（微软神经音色）的客户端协议实现。
 *
 * 这是 Edge 浏览器"大声朗读"用的免费接口，不需要 API key。协议是 WebSocket：
 *   1. 连接时带 Sec-MS-GEC 令牌（时间戳 + 固定 token 的 SHA-256）
 *   2. 发一条 speech.config 指定输出格式
 *   3. 每段文本发一条 SSML 请求，服务端回若干二进制帧，最后回 turn.end
 *
 * 本文件不依赖任何运行时 API（除 WebCrypto），Worker 和 Node 都能用，
 * 连接方式由调用方通过 connect 回调注入。
 */

import { cs64Digest } from './cs64'

export const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const BASE = 'speech.platform.bing.com/consumer/speech/synthesize/readaloud'
const CHROMIUM_VERSION = '143.0.3650.75'
export const SEC_MS_GEC_VERSION = `2-${CHROMIUM_VERSION}`
/** 1601-01-01 到 1970-01-01 的秒数 */
const WIN_EPOCH = 11644473600n

export const WSS_HEADERS: Record<string, string> = {
  Pragma: 'no-cache',
  'Cache-Control': 'no-cache',
  Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)' +
    ` Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0`,
  'Accept-Language': 'en-US,en;q=0.9',
}

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()
}

/**
 * 令牌 = SHA256(Windows文件时间刻度 + TrustedClientToken)。
 * 时间向下取整到 5 分钟，所以同一个 5 分钟窗口内令牌不变。
 */
export async function generateSecMsGec(nowMs = Date.now()): Promise<string> {
  let ticks = BigInt(Math.floor(nowMs / 1000)) + WIN_EPOCH
  ticks -= ticks % 300n
  // 转成 100 纳秒为单位的 Windows 文件时间
  ticks *= 10_000_000n
  const data = new TextEncoder().encode(`${ticks}${TRUSTED_CLIENT_TOKEN}`)
  const prefix = new TextEncoder().encode('Copyright (C) Microsoft Corporation. All rights reserved.')
  const input = new Uint8Array(prefix.length + data.length)
  input.set(prefix)
  input.set(data, prefix.length)
  const digest = await crypto.subtle.digest('SHA-256', input)
  return hex(cs64Digest(data, new DataView(digest))) + '-' + hex(digest)
}

function uuid(): string {
  return crypto.randomUUID().replace(/-/g, '')
}

export async function buildWssUrl(nowMs = Date.now()): Promise<string> {
  const gec = await generateSecMsGec(nowMs)
  return (
    `wss://${BASE}/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
    `&ConnectionId=${uuid()}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`
  )
}

export function voiceListUrl(): string {
  return `https://${BASE}/voices/list?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}`
}

function ts(): string {
  // 微软要求这个格式，末尾还得再补一个 Z（Edge 自己的历史遗留 bug）
  return new Date().toUTCString().replace('GMT', 'GMT+0000 (Coordinated Universal Time)')
}

export function speechConfigMessage(timed = false): string {
  return (
    `X-Timestamp:${ts()}\r\n` +
    'Content-Type:application/json; charset=utf-8\r\n' +
    'Path:speech.config\r\n\r\n' +
    '{"context":{"synthesis":{"audio":{"metadataoptions":{' +
    `"sentenceBoundaryEnabled":"${timed}","wordBoundaryEnabled":"${timed}"},` +
    '"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n'
  )
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 语速倍率 → SSML 的相对百分比：1.0 → +0%，1.5 → +50% */
export function rateToPercent(rate: number): string {
  const pct = Math.round((rate - 1) * 100)
  return `${pct >= 0 ? '+' : ''}${pct}%`
}

export function volumeToPercent(volume: number): string {
  const pct = Math.round((Math.min(Math.max(volume, 0), 1) - 1) * 100)
  return `${pct >= 0 ? '+' : ''}${pct}%`
}

export function pitchToHz(pitch: number): string {
  // 浏览器 API 的 pitch 是 0~2（1 为默认），换算成 ±50Hz 的范围
  const hz = Math.round((pitch - 1) * 50)
  return `${hz >= 0 ? '+' : ''}${hz}Hz`
}

export interface SsmlOptions {
  voice: string
  rate: string
  pitch: string
  volume: string
}

export function ssmlMessage(text: string, opt: SsmlOptions): string {
  const ssml =
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
    `<voice name='${opt.voice}'>` +
    `<prosody pitch='${opt.pitch}' rate='${opt.rate}' volume='${opt.volume}'>` +
    `${escapeXml(text)}` +
    `</prosody></voice></speak>`
  return (
    `X-RequestId:${uuid()}\r\n` +
    'Content-Type:application/ssml+xml\r\n' +
    `X-Timestamp:${ts()}Z\r\n` +
    'Path:ssml\r\n\r\n' +
    ssml
  )
}

/** 文本帧形如 "Key:Value\r\n...\r\n\r\nbody"，只需要 Path */
export function textFramePath(frame: string): string {
  const end = frame.indexOf('\r\n\r\n')
  const head = end < 0 ? frame : frame.slice(0, end)
  const m = head.match(/(?:^|\r\n)Path:([^\r\n]+)/)
  return m ? m[1].trim() : ''
}

/**
 * 各运行时给的二进制帧类型不一：workerd 默认给 Blob，ws 库给 Buffer，
 * 浏览器按 binaryType 给 Blob 或 ArrayBuffer。这里全部兼容。
 */
export type BinaryData = ArrayBuffer | ArrayBufferView | Blob

function isBlob(data: unknown): data is Blob {
  return (
    typeof data === 'object' &&
    data !== null &&
    typeof (data as Blob).arrayBuffer === 'function' &&
    !ArrayBuffer.isView(data) &&
    !(data instanceof ArrayBuffer)
  )
}

export async function toBytes(data: BinaryData): Promise<Uint8Array> {
  if (isBlob(data)) return new Uint8Array(await data.arrayBuffer())
  if (data instanceof Uint8Array) return data
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  return new Uint8Array(data)
}

/** 二进制帧：前 2 字节大端表示头部长度，其后是头部文本，再其后是音频 */
export async function parseBinaryFrame(
  data: BinaryData,
): Promise<{ path: string; audio: Uint8Array }> {
  const bytes = await toBytes(data)
  if (bytes.length < 2) return { path: '', audio: new Uint8Array(0) }
  const headerLength = (bytes[0] << 8) | bytes[1]
  const header = new TextDecoder().decode(bytes.subarray(2, 2 + headerLength))
  const m = header.match(/(?:^|\r\n)Path:([^\r\n]+)/)
  return {
    path: m ? m[1].trim() : '',
    audio: bytes.subarray(2 + headerLength),
  }
}

/* ------------------------------------------------------------------ 合成流程 */

/** 调用方注入的极简 socket 抽象，屏蔽 Worker / Node 的差异 */
export interface Socket {
  send(data: string): void
  close(): void
  /** 收到一帧：字符串是文本帧，其余是二进制帧 */
  onMessage(cb: (data: string | BinaryData) => void): void
  onClose(cb: () => void): void
  onError(cb: (err: unknown) => void): void
}

export interface SynthRun {
  text: string
  voice: string
}

export interface Boundary {
  type: 'WordBoundary' | 'SentenceBoundary'
  text: string
  startMs: number
}

function readBoundaries(frame: string, output: Boundary[]) {
  try {
    const events = JSON.parse(frame.slice(frame.indexOf('\r\n\r\n') + 4)).Metadata
    for (const { Type, Data } of events) {
      if (Type !== 'WordBoundary' && Type !== 'SentenceBoundary') continue
      if (typeof Data?.text?.Text !== 'string' || !Number.isFinite(Data.Offset)) continue
      // Microsoft timestamps use 100 ns ticks relative to the start of this turn.
      output.push({ type: Type, text: Data.text.Text, startMs: Math.round(Data.Offset / 10000) })
    }
  } catch {
    // Optional metadata must never break ordinary audio playback.
  }
}

export interface SynthOptions {
  boundaries?: Boundary[]
  rate: number
  pitch: number
  volume: number
  /** 单次合成的超时（毫秒） */
  timeoutMs?: number
}

export function concatAudio(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/**
 * 在一条连接上顺序合成多段文本，把 MP3 拼成一段返回。
 * 中英混排时按语种切好的多段共用一条连接，省掉重复握手。
 */
export function synthesize(
  socket: Socket,
  runs: SynthRun[],
  opt: SynthOptions,
): Promise<Uint8Array> {
  const timeoutMs = opt.timeoutMs ?? 20000
  const prosody = {
    rate: rateToPercent(opt.rate),
    pitch: pitchToHz(opt.pitch),
    volume: volumeToPercent(opt.volume),
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let index = 0
    let settled = false

    const timer = setTimeout(() => fail(new Error('语音合成超时')), timeoutMs)

    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        /* 忽略 */
      }
      if (!chunks.length) reject(new Error('没有收到音频数据'))
      else resolve(concatAudio(chunks))
    }

    const fail = (err: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        /* 忽略 */
      }
      reject(err instanceof Error ? err : new Error(String(err)))
    }

    const sendNext = () => {
      if (index >= runs.length) {
        finish()
        return
      }
      const run = runs[index++]
      socket.send(ssmlMessage(run.text, { ...prosody, voice: run.voice }))
    }

    // Blob → 字节是异步的，用串行队列保证音频分片顺序和 turn.end 的先后不被打乱
    let queue: Promise<void> = Promise.resolve()

    const handle = async (data: string | BinaryData) => {
      if (settled) return
      if (typeof data === 'string') {
        // turn.end 表示当前这段读完了，可以发下一段
        const path = textFramePath(data)
        if (path === 'audio.metadata' && opt.boundaries) readBoundaries(data, opt.boundaries)
        if (path === 'turn.end') sendNext()
        return
      }
      const { path, audio } = await parseBinaryFrame(data)
      if (path === 'audio' && audio.length) chunks.push(audio)
    }

    socket.onMessage((data) => {
      queue = queue.then(() => handle(data)).catch(fail)
    })
    // 关闭也要排在队列末尾，否则最后几片音频可能还没转完就被判定为空
    socket.onClose(() => {
      queue = queue.then(() => {
        if (opt.boundaries && !settled) fail(new Error('Incomplete timed synthesis'))
        else finish()
      }).catch(fail)
    })
    socket.onError((err) => fail(err))

    socket.send(speechConfigMessage(!!opt.boundaries))
    sendNext()
  })
}
