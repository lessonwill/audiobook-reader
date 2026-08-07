import { useEffect, useState } from 'react'
import { authStatus, login, logout, register } from '../lib/cloud'
import { lastSync, onSynced, setSyncEnabled, syncNow, type SyncSummary } from '../lib/sync'

/** 登录后书籍进度、书签、设置会在设备间同步；不登录则完全本地，行为和以前一样。 */
export default function AccountSection({ onAuthChange }: { onAuthChange: () => void }) {
  const [user, setUser] = useState<string | null>(null)
  const [registered, setRegistered] = useState<boolean | null>(null)
  const [name, setName] = useState('')
  const [pw, setPw] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [summary, setSummary] = useState<SyncSummary | null>(lastSync())

  useEffect(() => {
    void authStatus()
      .then((s) => {
        setRegistered(s.registered)
        setUser(s.user)
      })
      .catch(() => setRegistered(false))
    return onSynced(setSummary)
  }, [])

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy('')
    }
  }

  const doAuth = (mode: 'login' | 'register') =>
    run(mode === 'login' ? '正在登录…' : '正在创建账号…', async () => {
      if (name.trim().length < 2) throw new Error('用户名至少 2 个字符')
      if (pw.length < 8) throw new Error('密码至少 8 位')
      // 密码不出浏览器：这里先做 60 万次 PBKDF2，只把派生结果发出去
      const who = mode === 'login' ? await login(name.trim(), pw) : await register(name.trim(), pw)
      setUser(who)
      setRegistered(true)
      setPw('')
      setSyncEnabled(true)
      onAuthChange()
      await syncNow()
    })

  const doLogout = () =>
    run('正在退出…', async () => {
      await logout()
      setUser(null)
      setSyncEnabled(false)
      onAuthChange()
    })

  if (registered === null) return <p className="tip compact">正在检查登录状态…</p>

  if (user) {
    const when = summary
      ? new Date(summary.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
      : '尚未同步'
    return (
      <>
        <div className="set-row">
          <div className="set-label">
            <span>已登录</span>
            <em>{user}</em>
          </div>
          <div className="set-ctl">
            <button className="btn ghost tiny-btn" onClick={() => void doLogout()}>
              退出登录
            </button>
          </div>
        </div>
        <div className="set-row">
          <div className="set-label">
            <span>上次同步</span>
            <em>
              {when}
              {summary ? ` · 已同步 ${summary.pushed} 本` : ''}
            </em>
          </div>
          <div className="set-ctl">
            <button
              className="btn ghost tiny-btn"
              disabled={!!busy}
              onClick={() => void run('同步中…', async () => void (await syncNow()))}
            >
              {busy || '立即同步'}
            </button>
          </div>
        </div>
        {!!summary?.cloudOnly.length && (
          <p className="tip compact">
            云端还有 {summary.cloudOnly.length} 本书本机没有。书籍文件的云端存储在下一步做，
            现在同步的是阅读进度、书签和设置。
          </p>
        )}
        {error && <div className="warn">{error}</div>}
      </>
    )
  }

  return (
    <>
      <p className="tip compact">
        {registered
          ? '登录后，阅读进度、书签和设置会在你的设备之间同步。不登录则完全本地，和现在一样。'
          : '还没有账号。第一次设置的用户名密码即为唯一账号，之后不再开放注册。'}
      </p>
      <div className="set-row">
        <div className="set-label">
          <span>用户名</span>
        </div>
        <div className="set-ctl">
          <input
            className="set-input"
            autoComplete="username"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
      </div>
      <div className="set-row">
        <div className="set-label">
          <span>密码</span>
          <em>至少 8 位</em>
        </div>
        <div className="set-ctl">
          <input
            className="set-input"
            type="password"
            autoComplete={registered ? 'current-password' : 'new-password'}
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void doAuth(registered ? 'login' : 'register')
            }}
          />
        </div>
      </div>
      <button
        className="btn primary wide"
        disabled={!!busy}
        onClick={() => void doAuth(registered ? 'login' : 'register')}
      >
        {busy || (registered ? '登录' : '创建账号')}
      </button>
      {error && <div className="warn">{error}</div>}
      {busy && <p className="tip compact">正在本地计算密钥（60 万次迭代），密码不会发送到服务器。</p>}
    </>
  )
}
