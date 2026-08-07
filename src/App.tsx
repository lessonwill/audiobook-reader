import { useCallback, useEffect, useState } from 'react'
import Library from './components/Library'
import Reader from './components/Reader'
import SettingsPanel from './components/SettingsPanel'
import { authStatus } from './lib/cloud'
import { deleteBook, getAllProgress, listBooks, loadSettings, saveSettings } from './lib/db'
import {
  importCloudBook,
  installFlushHooks,
  onPhase,
  onSynced,
  setSyncEnabled,
  syncNow,
  type Phase,
} from './lib/sync'
import type { CloudBookState } from './lib/cloudTypes'
import { importFile } from './lib/import'
import type { BookMeta, Progress, Settings } from './lib/types'
import { DEFAULT_SETTINGS } from './lib/types'

export default function App() {
  const [ready, setReady] = useState(false)
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS)
  const [books, setBooks] = useState<BookMeta[]>([])
  const [progress, setProgress] = useState<Record<string, Progress>>({})
  const [current, setCurrent] = useState<BookMeta | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [cloudOnly, setCloudOnly] = useState<CloudBookState[]>([])
  const [showSettings, setShowSettings] = useState(false)

  const refresh = useCallback(async () => {
    const [bs, ps] = await Promise.all([listBooks(), getAllProgress()])
    setBooks(bs)
    setProgress(ps)
    return bs
  }, [])

  useEffect(() => {
    void (async () => {
      setSettings(await loadSettings())
      await refresh()
      setReady(true)
      // 已登录就开启后台同步；未登录时应用完全本地，行为不变
      const status = await authStatus().catch(() => null)
      if (status?.user) {
        setSyncEnabled(true)
        void syncNow().catch(() => {})
      }
    })()
    return installFlushHooks()
  }, [refresh])

  /* 同步回来的进度和设置要立刻反映到界面 */
  useEffect(
    () =>
      onSynced((s) => {
        void refresh()
        setCloudOnly(s.cloudOnly)
        if (s.settingsUpdated) void loadSettings().then(setSettings)
      }),
    [refresh],
  )

  /* 同步/上传/下载进行中时在书架顶部给个提示 */
  useEffect(
    () =>
      onPhase((p: Phase) => {
        const text: Record<Phase['kind'], string | null> = {
          idle: null,
          syncing: '正在同步…',
          uploading: `正在上传书籍到云端：${p.detail ?? ''}`,
          downloading: `正在从云端下载：${p.detail ?? ''}`,
        }
        setBusy(text[p.kind])
      }),
    [],
  )

  /* 主题跟随设置，书架和阅读页共用 */
  useEffect(() => {
    document.body.dataset.theme = settings.theme
  }, [settings.theme])

  /* 安卓返回键 / 浏览器后退回到书架 */
  useEffect(() => {
    const onPop = () => {
      setCurrent(null)
      void refresh() // 回书架时把刚读的进度同步过来
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [refresh])

  const patchSettings = useCallback((patch: Partial<Settings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch }
      void saveSettings(next)
      return next
    })
  }, [])

  const openBook = (b: BookMeta) => {
    history.pushState({ book: b.id }, '')
    setCurrent(b)
  }

  const exitBook = () => {
    if (history.state?.book) {
      history.back() // popstate 里会顺带刷新进度
    } else {
      setCurrent(null)
      void refresh()
    }
  }

  const handleImport = async (files: File[]) => {
    let opened: BookMeta | null = null
    for (let i = 0; i < files.length; i++) {
      const f = files[i]
      setBusy(`正在解析 ${f.name}（${i + 1}/${files.length}）…`)
      try {
        const { meta, duplicate } = await importFile(f)
        if (!opened) opened = meta
        if (duplicate) setBusy(`《${meta.title}》已经在书架里了`)
      } catch (e) {
        setBusy(`${f.name} 导入失败：${(e as Error).message}`)
        await new Promise((r) => setTimeout(r, 2600))
      }
    }
    const list = await refresh()
    setBusy(null)
    // 只导入一本时直接进入阅读页
    if (files.length === 1 && opened) {
      const fresh = list.find((b) => b.id === opened!.id)
      if (fresh) openBook(fresh)
    }
  }

  const handleDownload = async (state: CloudBookState) => {
    try {
      const id = await importCloudBook(state)
      const list = await refresh()
      const fresh = list.find((b) => b.id === id)
      if (fresh) openBook(fresh)
    } catch (e) {
      setBusy(`下载失败：${(e as Error).message}`)
      setTimeout(() => setBusy(null), 4000)
    }
  }

  const handleDelete = async (b: BookMeta) => {
    if (!confirm(`从书架删除《${b.title}》？阅读进度和书签会一起清掉。`)) return
    await deleteBook(b.id)
    await refresh()
  }

  if (!ready) return <div className="boot">正在打开书架…</div>

  return (
    <>
      {current ? (
        <Reader
          book={current}
          settings={settings}
          onSettingsChange={patchSettings}
          onOpenSettings={() => setShowSettings(true)}
          onExit={exitBook}
        />
      ) : (
        <Library
          books={books}
          progress={progress}
          busy={busy}
          cloudOnly={cloudOnly}
          onImport={(files) => void handleImport(files)}
          onOpen={openBook}
          onDelete={(b) => void handleDelete(b)}
          onDownload={(c) => void handleDownload(c)}
          onOpenSettings={() => setShowSettings(true)}
        />
      )}

      {showSettings && (
        <SettingsPanel
          settings={settings}
          onChange={patchSettings}
          onClose={() => setShowSettings(false)}
          onAuthChange={() => {
            void refresh()
            void loadSettings().then(setSettings)
          }}
        />
      )}
    </>
  )
}
