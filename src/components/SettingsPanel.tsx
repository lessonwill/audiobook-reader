import { useEffect, useMemo, useState } from 'react'
import { Speaker, onVoicesReady, ttsSupported, voicesFor } from '../lib/tts'
import type { Settings, Theme } from '../lib/types'

const THEMES: { key: Theme; label: string }[] = [
  { key: 'light', label: '白天' },
  { key: 'sepia', label: '羊皮纸' },
  { key: 'dark', label: '夜间' },
]

const SAMPLE = '这是一段试听。中英混排时，会自动切换到 English voice 再切回中文。'

interface Props {
  settings: Settings
  onChange: (patch: Partial<Settings>) => void
  onClose: () => void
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

export default function SettingsPanel({ settings, onChange, onClose }: Props) {
  const [, setTick] = useState(0)
  const speaker = useMemo(() => new Speaker(), [])

  useEffect(() => onVoicesReady(() => setTick((t) => t + 1)), [])
  useEffect(() => () => speaker.stop(), [speaker])

  const zhVoices = voicesFor('zh')
  const enVoices = voicesFor('en')

  const preview = () => {
    speaker.prime()
    speaker.speak(SAMPLE, settings, { onDone: () => {} })
  }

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
          {!ttsSupported() && (
            <div className="warn">
              这个浏览器没有 Web Speech API，无法朗读。建议用 Chrome、Edge 或 Safari。
            </div>
          )}

          <h3 className="set-group">声音</h3>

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

          <Row label="英文音色" hint={`${enVoices.length} 个可用`}>
            <select
              value={settings.enVoiceURI}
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

          <button className="btn ghost wide" onClick={preview}>
            🔊 试听当前音色
          </button>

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

          <p className="tip">
            音色列表来自操作系统 / 浏览器：Windows 在“语音设置”里加中文语音包，macOS 在
            “系统设置 → 辅助功能 → 朗读内容”里下载，Android/iOS 装对应 TTS 引擎后会自动出现。
          </p>
        </div>
      </aside>
    </>
  )
}
