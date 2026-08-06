# 我的有声书

一个类微信读书的 PWA：把 EPUB / TXT 拖进浏览器，自动解析出书名、作者、封面、目录和正文，
按章节朗读并高亮当前句子。**书籍不上传服务器**，解析、朗读、进度全部在本地完成，装成 App 后
断网也能用。

## 快速开始

```bash
npm install
npm run dev          # http://localhost:5180
npm run build        # 产物在 dist/，任意静态服务器即可托管
npm run preview
```

手机访问需要 HTTPS（或 localhost）才能注册 Service Worker 并安装为 App。局域网调试可以用
`npm run dev -- --host` 加自签证书，或直接把 `dist/` 丢到任意 HTTPS 静态站点。

## 已实现

| 能力 | 说明 |
| --- | --- |
| 导入 | 拖拽或点选，支持 EPUB（含 EPUB2/EPUB3 目录、封面、插图）与 TXT（UTF-8 / GBK / Big5 / UTF-16 自动嗅探） |
| 目录 | EPUB 优先读 EPUB3 `nav`，回退 NCX；TXT 按「第 N 章 / 序章 / 楔子 / Chapter N」识别，无标记时按字数分段 |
| 朗读 | Web Speech API，按句送入引擎，播放 / 暂停 / 上一句 / 下一句 / 上一章 / 下一章 |
| 中英混读 | 同一句内按语种切段，中文段用中文音色、英文段用英文音色，中英音色可分别指定 |
| 高亮 | 当前朗读句高亮，自动滚动到视野中央；点击任意句子即可从那里开始读 |
| 定时关闭 | 15/30/45/60 分钟，或「读完本章」 |
| 进度 | 章节 + 句子级进度自动保存，重开浏览器接着读；书架显示百分比与「继续阅读」 |
| 书签 | 任意位置加书签，侧栏可跳转 / 删除 |
| 外观 | 白天 / 羊皮纸 / 夜间三套主题，字号与行距可调 |
| PWA | manifest + Service Worker 离线壳，可安装到桌面 / 主屏 |
| 快捷键 | 空格播放暂停，← → 上下句，PageUp/PageDown 翻章，Esc 关侧栏 |

## 架构

```
src/
  lib/
    epub.ts      解 zip → container.xml → OPF → spine/nav/NCX → 逐章抽块
    txt.ts       编码嗅探 + 章节识别 + 分段
    segment.ts   分句 & 中英语种切分（朗读粒度的基础）
    tts.ts       Speaker：按句朗读、语种切段、音色选择、异常兜底
    db.ts        IndexedDB：books / chapters / progress / bookmarks / kv
    import.ts    导入编排 + 全书进度计算
    wake.ts      Wake Lock + 静音音轨，防止息屏/切后台打断朗读
  hooks/
    usePlayer.ts 播放状态机：章节加载、逐句推进、定时关闭、进度落盘
  components/    Library / Reader / PlayerBar / SettingsPanel / Cover / icons
```

### 几个关键决定

**没有用 epub.js。** 它把内容渲染进 iframe，拿不到稳定的句级节点，做不了「高亮当前朗读句 +
点句跳转」。这里改成自己解 zip、走 DOM 抽出块级结构，导入时就把正文切成句子存进 IndexedDB，
渲染时每句一个 `<span data-si>`，朗读位置、高亮、进度用的是同一个句序号。

**按句喂给语音引擎，而不是整段。** 一次性把长段落送进 `speechSynthesis`，暂停、跳转、高亮
都会失准，Chrome 还会在约 15 秒后静默中断。所以：句子在导入时固化（超长句在次级标点处兜底切分），
朗读时逐句 `speak()`，并加了两道保险——每 5 秒 `resume()` 一次绕开 Chrome 的中断问题，以及一个
按预估时长触发的 watchdog，防止 `onend` 不回调导致永久卡住。

**中英混排按语种切段朗读。** 中文音色念英文、英文音色念中文都很难听。分句之后再把句子切成语种
连续段，逐段用对应音色朗读，但对外仍然是「一句」，所以高亮和进度不受影响。过短的英文片段
（如「他说 A 就是 A」里的单字母）会并回中文段，避免频繁切换音色。

**目录随书目一起存。** 章节正文按 `[bookId, index]` 分行存放，打开书时只读当前章；目录标题冗余
存在书目记录里，避免为了画目录把整本书反序列化出来。

## 测试

```bash
npm run test         # 三套一起跑
npm run test:parse   # Node + jsdom：分句、中英切分、EPUB/TXT 解析（含 GBK）
npm run test:ui      # 无头 Chrome：导入 → 阅读 → 跳转 → 进度持久化 → 响应式
npm run test:tts     # 无头 Chrome + 打桩语音引擎：自动推进、暂停/继续、音色切换、连读、定时
```

`test:ui` / `test:tts` 需要先 `npm run build && npm run preview`（或设 `APP_URL` 指向已启动的服务），
并依赖本机 `/usr/bin/google-chrome`。无头 Chrome 没有语音引擎，所以朗读状态机是用打桩的
`speechSynthesis` 验证的——真实音色效果仍需在装有中文语音包的设备上试听。

## 部署到 Cloudflare Pages

构建产物是纯静态的，`dist/` 直接丢上去即可。仓库里已经准备好：

- `public/_headers`：带 hash 的资源永久缓存，`index.html` / `sw.js` 不缓存（否则 PWA 更新推不下去）
- `.github/workflows/deploy.yml`：push 到 `main` 自动跑解析层单测 + 构建 + 部署

> **不要加 `_redirects` 的 SPA 回退规则。** 这个应用没有前端路由——打开书用的是
> `history.pushState(state, '')`，不传 URL，地址栏始终是 `/`，不存在需要回退的深链接。
> 而 Cloudflare 的静态资源服务本身会做 `/index`、`.html` 的规范化，`/* /index.html 200`
> 会被判定为无限循环（`code: 100324`）导致部署直接失败。

**方式一 · 在 Cloudflare 控制台连 Git（最省事，不用配密钥）**

Workers & Pages → Create → Pages → Connect to Git，选中仓库后填：

| 项 | 值 |
| --- | --- |
| Framework preset | None |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Node version | 环境变量 `NODE_VERSION=22` |

**方式二 · 用仓库里的 GitHub Actions**

在 GitHub 仓库 Settings → Secrets and variables → Actions 添加两个 secret：

- `CLOUDFLARE_API_TOKEN`：Cloudflare 控制台 My Profile → API Tokens → Create Token，
  用 **Edit Cloudflare Workers** 模板，或自定义权限 `Account / Cloudflare Pages / Edit`
- `CLOUDFLARE_ACCOUNT_ID`：Cloudflare 控制台右侧栏的 Account ID

之后每次 push 到 `main` 就会自动部署。

上线后是 HTTPS，Service Worker 能注册，手机上可以「添加到主屏幕」当 App 用。

## 浏览器与音色

朗读依赖系统的语音引擎，不同设备音色差别很大：

- **Windows**：设置 → 时间和语言 → 语音，添加中文语音包（Edge 上还能用微软在线音色，质量最好）
- **macOS / iOS**：系统设置 → 辅助功能 → 朗读内容 → 系统声音，下载中文（如「婷婷」）
- **Android**：设置 → 无障碍 → 文字转语音，装 Google 语音或讯飞等引擎
- **Linux**：需要 speech-dispatcher + 中文语音（如 espeak-ng），效果一般

设置面板里会列出当前设备可用的中英文音色，可分别指定并试听。列表为空说明系统没装语音引擎。

## 已知限制

- MOBI / AZW3 / PDF 不支持——浏览器里没法可靠转换，需要后端跑 Calibre（见下）。
- 手机锁屏后朗读是否继续取决于系统策略。已经加了 Wake Lock 和静音音轨兜底，但 iOS 上仍可能被挂起。
- 浏览器内置音色是免费方案，音质和情感表现不如云端 TTS。
- EPUB 的复杂排版（分栏、脚注弹层、SVG 图文混排）会被拍平成段落，以朗读优先。

## 后续可以接的东西

1. **格式转换后端**：Node/Next.js API + Calibre `ebook-convert`，把 MOBI/AZW3/PDF 转成 EPUB 再走现有前端流程。
2. **云端 TTS**：把 `lib/tts.ts` 的 `Speaker` 抽成接口，加一个走服务端合成 + 音频流播放的实现
   （Azure / 火山 / MiniMax 都可以），按句合成、预取下一句，播放层和高亮逻辑可以完全复用。
3. **多端同步**：现在书和进度都在 IndexedDB。要跨设备的话，进度和书签体量很小，单独同步即可，
   书本身仍留在本地更省事也更隐私。
