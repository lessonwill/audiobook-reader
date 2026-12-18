import { useEffect, useMemo, useState } from 'react'
import { fetchCloudVoices, RemoteSpeaker, type CloudVoice } from '../lib/remoteTts'
import AccountSection from './AccountSection'
import { Speaker, onVoicesReady, ttsSupported, voicesFor } from '../lib/tts'
import type { Settings, Theme } from '../lib/types'

const THEMES: { key: Theme; label: string }[] = [
  { key: 'light', label: '白天' },
  { key: 'sepia', label: '羊皮纸' },
  { key: 'dark', label: '夜间' },
]

const SAMPLE = '这是一段试听。中英混排时，用同一个声音读 English words 会更连贯。'

interface Props {
  settings: Settings
  onChange: (patch: Partial<Settings>) => void
  onClose: () => void
  /** 登录状态变化后让 App 重新加载书架和设置 */
  onAuthChange: () => void
}

function Row({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <div className="set-row">
      <div className="set-label">
        <span>{label}</span>
        {hint && <em>{hint}</em>}
      </div>
      <div className="set-ctl">{children}</div>
    </div>
  )
}

export default function SettingsPanel({ settings, onChange, onClose, onAuthChange }: Props) {
  const [, setTick] = useState(0)
  const browserSpeaker = useMemo(() => new Speaker(), [])
  const cloudSpeaker = useMemo(() => new RemoteSpeaker(), [])

  const [cloudVoices, setCloudVoices] = useState<CloudVoice[] | null>(null)
  const [voiceError, setVoiceError] = useState<string | null>(null)
  const [loadingVoices, setLoadingVoices] = useState(false)

  useEffect(() => onVoicesReady(() => setTick((t) => t + 1)), [])
  useEffect(
    () => () => {
      browserSpeaker.stop()
      cloudSpeaker.stop()
    },
    [browserSpeaker, cloudSpeaker],
  )

  /* 云端音色列表按需拉取；改了接口地址要重新拉 */
  useEffect(() => {
    setVoiceError(null)
    if (settings.engine !== 'cloud') return
    let alive = true
    setLoadingVoices(true)
    fetchCloudVoices(settings.apiBase)
      .then((v) => alive && setCloudVoices(v))
      .catch((e: Error) => alive && setVoiceError(e.message))
      .finally(() => alive && setLoadingVoices(false))
    return () => {
      alive = false
    }
  }, [settings.engine, settings.apiBase])

  const zhVoices = voicesFor('zh')
  const enVoices = voicesFor('en')
  const cloudZh = (cloudVoices ?? []).filter((v) => v.lang === 'zh')
  const cloudEn = (cloudVoices ?? []).filter((v) => v.lang === 'en')
  const isCloud = settings.engine !== 'browser'
  const isOpenAI = settings.engine === 'openai'

  const preview = () => {
    setVoiceError(null)
    const s = isCloud ? cloudSpeaker : browserSpeaker
    s.prime()
    s.speak(SAMPLE, settings, {
      onDone: () => {},
      onError: (m) => setVoiceError(m),
    })
  }

  const voiceLabel = (v: CloudVoice) =>
    `${v.label}（${v.gender}${v.tags.length ? ' · ' + v.tags.slice(0, 2).join('/') : ''}）`

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <aside className="settings" role="dialog" aria-label="朗读设置">
        <header className="settings-head">
          <h2>朗读设置</h2>
          <button className="icon-btn" onClick={onClose} title="关闭">
            ✕
          </button>
        </header>

        <div className="settings-body">
          <h3 className="set-group">云端同步</h3>
          <AccountSection onAuthChange={onAuthChange} />

          <h3 className="set-group">朗读引擎</h3>

          <Row label="音色来源">
            <div className="seg engine-options">
              <button
                className={!isCloud ? 'on' : ''}
                onClick={() => onChange({ engine: 'browser' })}
              >
                系统自带
              </button>
              <button
                className={isCloud && !isOpenAI ? 'on' : ''}
                onClick={() => onChange({ engine: 'cloud' })}
              >
                云端神经音色
              </button>
              <button
                className={isOpenAI ? 'on' : ''}
                onClick={() => onChange({ engine: 'openai' })}
              >
                OpenAI
              </button>
            </div>
          </Row>

          <p className="tip compact">
            {isOpenAI
              ? 'AI-generated narration. Sign in to use paid OpenAI audio. Current and next sentences are sent to OpenAI.'
              : isCloud
              ? '用微软神经音色合成，音质接近真人，所有设备效果一致；需要联网，音频会缓存复用。'
              : '用你设备自带的语音引擎，完全离线、零延迟，但音质取决于系统装了什么语音包。'}
          </p>


          {!isOpenAI && (
            <>
              <Row label="混排音色">
                <label className="switch">
                  <input
                    type="checkbox"
                    checked={settings.singleVoiceMixed}
                    onChange={(e) => onChange({ singleVoiceMixed: e.target.checked })}
                  />
                  <span />
                </label>
              </Row>

              <p className="tip compact">
                开启后，中英文夹杂的句子会统一用主音色朗读；关闭后才按语种切换中英文音色。
              </p>
            </>
          )}

          {!isCloud && !ttsSupported() && (
            <div className="warn">
              这个浏览器没有 Web Speech API，无法用系统音色朗读。切到「云端神经音色」即可。
            </div>
          )}

          {isOpenAI ? (
            <>
              {voiceError && <div className="warn">{voiceError}</div>}
              <Row label="OpenAI">
                <div className="seg">
                  {(['marin', 'cedar'] as const).map((voice) => (
                    <button
                      key={voice}
                      className={settings.openaiVoice === voice ? 'on' : ''}
                      onClick={() => onChange({ openaiVoice: voice })}
                    >
                      {voice === 'marin' ? 'Marin' : 'Cedar'}
                    </button>
                  ))}
                </div>
              </Row>
              <Row label="Audio quality" hint={settings.openaiQuality === 'saver' ? '8 kHz · ~29 MB/h' : '24 kHz · ~173 MB/h'}>
                <div className="seg">
                  {(['lossless', 'saver'] as const).map((quality) => (
                    <button
                      key={quality}
                      className={settings.openaiQuality === quality ? 'on' : ''}
                      onClick={() => onChange({ openaiQuality: quality })}
                    >
                      {quality === 'lossless' ? 'Lossless' : 'Data saver'}
                    </button>
                  ))}
                </div>
              </Row>
            </>
          ) : isCloud ? (
            <>
              {voiceError && <div className="warn">{voiceError}</div>}

              <Row
                label="中文音色"
                hint={loadingVoices ? '加载中…' : `${cloudZh.length} 个可用`}
              >
                <select
                  value={settings.cloudZhVoice}
                  onChange={(e) => onChange({ cloudZhVoice: e.target.value })}
                >
                  {!cloudZh.some((v) => v.name === settings.cloudZhVoice) && (
                    <option value={settings.cloudZhVoice}>{settings.cloudZhVoice}</option>
                  )}
                  {cloudZh.map((v) => (
                    <option key={v.name} value={v.name}>
                      {voiceLabel(v)}
                    </option>
                  ))}
                </select>
              </Row>

              <Row
                label="英文音色"
                hint={settings.singleVoiceMixed ? '混排时沿用中文音色' : loadingVoices ? '加载中…' : `${cloudEn.length} 个可用`}
              >
                <select
                  value={settings.cloudEnVoice}
                  disabled={settings.singleVoiceMixed}
                  onChange={(e) => onChange({ cloudEnVoice: e.target.value })}
                >
                  {!cloudEn.some((v) => v.name === settings.cloudEnVoice) && (
                    <option value={settings.cloudEnVoice}>{settings.cloudEnVoice}</option>
                  )}
                  {cloudEn.map((v) => (
                    <option key={v.name} value={v.name}>
                      {voiceLabel(v)}
                    </option>
                  ))}
                </select>
              </Row>

              <Row label="接口地址" hint="留空 = 与本站同源">
                <input
                  className="set-input"
                  type="url"
                  placeholder="https://…workers.dev"
                  value={settings.apiBase}
                  onChange={(e) => onChange({ apiBase: e.target.value.trim() })}
                />
              </Row>
            </>
          ) : (
            <>
              <Row label="中文音色" hint={`${zhVoices.length} 个可用`}>
                <select
                  value={settings.zhVoiceURI}
                  onChange={(e) => onChange({ zhVoiceURI: e.target.value })}
                >
                  <option value="">自动选择</option>
                  {zhVoices.map((v) => (
                    <option key={v.voiceURI} value={v.voiceURI}>
                      {v.name} ({v.lang}){v.localService ? '' : ' · 在线'}
                    </option>
                  ))}
                </select>
              </Row>

              <Row
                label="英文音色"
                hint={settings.singleVoiceMixed ? '混排时沿用中文音色' : `${enVoices.length} 个可用`}
              >
                <select
                  value={settings.enVoiceURI}
                  disabled={settings.singleVoiceMixed}
                  onChange={(e) => onChange({ enVoiceURI: e.target.value })}
                >
                  <option value="">自动选择</option>
                  {enVoices.map((v) => (
                    <option key={v.voiceURI} value={v.voiceURI}>
                      {v.name} ({v.lang}){v.localService ? '' : ' · 在线'}
                    </option>
                  ))}
                </select>
              </Row>
            </>
          )}

          <button className="btn ghost wide" onClick={preview}>
            🔊 试听当前音色
          </button>

          <h3 className="set-group">语音</h3>

          <Row label="语速" hint={`${settings.rate.toFixed(2)}x`}>
            <input
              type="range"
              min={0.5}
              max={3}
              step={0.05}
              value={settings.rate}
              onChange={(e) => onChange({ rate: Number(e.target.value) })}
            />
          </Row>

          <Row label="音量" hint={`${Math.round(settings.volume * 100)}%`}>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={settings.volume}
              onChange={(e) => onChange({ volume: Number(e.target.value) })}
            />
          </Row>

          {!isCloud && (
            <Row label="音调" hint={settings.pitch.toFixed(1)}>
              <input
                type="range"
                min={0}
                max={2}
                step={0.1}
                value={settings.pitch}
                onChange={(e) => onChange({ pitch: Number(e.target.value) })}
              />
            </Row>
          )}

          <Row label="句间停顿" hint={`${settings.sentenceGap} ms`}>
            <input
              type="range"
              min={0}
              max={1500}
              step={50}
              value={settings.sentenceGap}
              onChange={(e) => onChange({ sentenceGap: Number(e.target.value) })}
            />
          </Row>

          <Row label="连读下一章">
            <label className="switch">
              <input
                type="checkbox"
                checked={settings.autoNextChapter}
                onChange={(e) => onChange({ autoNextChapter: e.target.checked })}
              />
              <span />
            </label>
          </Row>

          <h3 className="set-group">版面</h3>

          <Row label="正文字号" hint={`${settings.fontSize}px`}>
            <input
              type="range"
              min={14}
              max={30}
              step={1}
              value={settings.fontSize}
              onChange={(e) => onChange({ fontSize: Number(e.target.value) })}
            />
          </Row>

          <Row label="行距" hint={settings.lineHeight.toFixed(1)}>
            <input
              type="range"
              min={1.4}
              max={2.6}
              step={0.1}
              value={settings.lineHeight}
              onChange={(e) => onChange({ lineHeight: Number(e.target.value) })}
            />
          </Row>

          <Row label="主题">
            <div className="seg">
              {THEMES.map((t) => (
                <button
                  key={t.key}
                  className={settings.theme === t.key ? 'on' : ''}
                  onClick={() => onChange({ theme: t.key })}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </Row>

          {!isCloud && (
            <p className="tip">
              系统音色来自操作系统：Windows 在「语音设置」里加中文语音包，macOS 在
              「系统设置 → 辅助功能 → 朗读内容」里下载增强版，Android/iOS 装对应 TTS
              引擎或下载「增强/高级」语音后会自动出现。
            </p>
          )}
        </div>
      </aside>
    </>
  )
}
