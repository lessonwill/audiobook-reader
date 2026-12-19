# 我的有声书 · Audiobook Reader

[简体中文](#简体中文) · [English](#english) · [在线体验 / Open the app](https://read.lessonwill.xyz)

## 简体中文

我的有声书是一款可以安装到桌面或手机主屏幕的渐进式网页应用（PWA）。导入电子书后，可以按章节逐句朗读，边听边看当前句子。书籍和阅读记录默认保存在当前浏览器。启用云端音色时，待朗读的文本会发送到语音服务。登录并启用同步后，书籍原文件和阅读记录会同步到 Cloudflare R2。

### 功能

| 功能 | 说明 |
| --- | --- |
| 导入 | 拖拽或选择 EPUB、TXT、Markdown、MOBI、AZW、AZW3 或 AMZ3。Markdown 按纯文本导入。 |
| 目录 | EPUB 优先读取 EPUB3 导航，回退到 NCX。TXT 自动识别常见中文章节标题和 `Chapter N`，无章节标题时按长度分段。 |
| 朗读 | 支持系统音色和微软神经音色，可分别选择中英文音色。同一句内按语种切段朗读。 |
| 播放 | 高亮并自动滚动到当前句，点击任意句子即可从那里开始。可切换句子或章节、调语速，或设置 15／30／45／60 分钟及读完本章后停止。 |
| 书架 | 自动保存章节和句子级进度，支持书签、阅读百分比和继续阅读。 |
| 外观 | 白天、羊皮纸和夜间主题，字号与行距可调。 |
| 快捷键 | 空格播放或暂停，←／→ 切换句子，Page Up／Page Down 切换章节，Esc 关闭侧栏。 |

应用通过 Service Worker 缓存页面。缓存完成后，可离线打开已导入的书，并使用设备上已安装的离线音色。系统音色取决于设备与浏览器，可在设置里选择并试听。PDF 和 FB2 暂不支持。复杂 EPUB 版式会简化为适合朗读的内容，手机锁屏后能否继续播放取决于系统策略。

### 本地运行

```bash
npm install
npm run dev           # http://localhost:5180
npm run build         # 构建到 dist/
npm run preview       # 预览构建产物
npm run dev:worker    # Cloudflare Worker，http://localhost:8796
```

Service Worker 和 PWA 安装需要 HTTPS 或 localhost。仅使用本地书架和系统语音时，可将 `dist/` 部署到静态站点。云端音色、账号和同步需要 Worker API。浏览器按站点来源隔离本地书架，建议始终使用同一个访问地址。

### 云端音色与同步

- **云端朗读**通过同源 Worker 请求微软语音服务。`/api/tts` 返回句子对应的 MP3，`/api/voices` 返回可用音色。播放时会预取下一句，语速由浏览器调整。
- **单用户账号**由首次注册创建。浏览器始终从本地 IndexedDB 读取书籍，登录后会在后台同步进度、书签、朗读设置和书籍原文件。新设备登录后，可从云端书架下载原文件并在本地解析。每本书的上传上限为 50 MB。
- **合并规则**使用更新时间决定进度与设置的最终版本。书签按 ID 合并，并同步删除记录。进度只在阅读位置变化时保存。重解析导致句序变化时，会用句首文本在附近定位。改动约 15 秒后同步，页面切到后台或退出时会尝试立即同步。

### 项目结构

- `src/lib/` 负责文件导入、电子书解析、分句、中英文切分、IndexedDB、语音和同步。
- `src/hooks/usePlayer.ts` 管理播放状态、章节加载、定时停止和阅读进度。
- `src/components/` 包含书架、阅读器、播放栏和设置界面。
- `worker/` 提供云端语音、认证、同步及基于 R2 的书籍存储。

导入时将文本切分为句子并按章存储。播放、高亮、点击跳转和进度共用同一套句子位置。目录随书目保存，因此打开目录只需读取书目，无需加载整本书。

### 测试与部署

| 命令 | 覆盖范围 |
| --- | --- |
| `npm test` | 运行解析、云端语音协议、浏览器界面和播放控制测试。 |
| `npm run test:parse` | 电子书解析、分句和中英文切分。 |
| `npm run test:edgetts` | 云端语音协议及合成。 |
| `npm run test:ui` / `npm run test:tts` | 导入、跳转、进度持久化、PWA 和播放状态。 |
| `npm run test:cloudstack` | 运行 `test:sync`、`test:devices`、`test:cloud`，覆盖同步、双设备和云端音色。 |

界面与播放测试需先启动应用，或通过 `APP_URL` 指定测试地址。云端集成测试需先构建应用并启动本地 Worker。浏览器脚本使用 `/usr/bin/google-chrome`。系统音色的播放控制用模拟语音引擎测试，实际音色需在设备上试听。

部署完整功能时，按 [wrangler.jsonc](wrangler.jsonc) 配置 Cloudflare Worker、静态资源和 R2。创建 `audiobook-reader` R2 桶，并将 `AUTH_SECRET` 设为 Worker 密钥。本地开发将该值放在 `.dev.vars`。[GitHub Actions 工作流](.github/workflows/deploy.yml) 使用 Node.js 22，在推送到 `main` 时运行解析测试和构建。配置 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID` 后，工作流会通过 Wrangler 部署。

## English

Audiobook Reader is a progressive web app (PWA) you can install on your desktop or home screen. Import an ebook, listen chapter by chapter, and follow the highlighted sentence as it plays. Books and reading activity stay in your current browser by default. Cloud voices send the text being read to a speech service. Signing in and enabling sync stores original book files and reading data in Cloudflare R2.

### Features

| Feature | Details |
| --- | --- |
| Import | Drop or select EPUB, TXT, Markdown, MOBI, AZW, AZW3, or AMZ3 files. Markdown is imported as plain text. |
| Contents | EPUB uses the EPUB3 navigation document first, with NCX as a fallback. TXT recognizes common Chinese chapter headings and `Chapter N`. Text without headings is split by length. |
| Voices | Choose device voices or Microsoft neural voices, with separate options for Chinese and English. Mixed-language sentences are spoken using the voice for each segment. |
| Playback | The current sentence is highlighted and scrolled into view. Click any sentence to start there, skip by sentence or chapter, change speed, or set a sleep timer for 15, 30, 45, or 60 minutes or the end of the chapter. |
| Library | Saves chapter and sentence progress automatically, displays completion percentages, and supports bookmarks and resuming where you left off. |
| Appearance | Day, sepia, and night themes with adjustable text size and line spacing. |
| Shortcuts | Space plays or pauses, Left and Right move between sentences, Page Up and Page Down move between chapters, and Esc closes the sidebar. |

A service worker caches the app. Once cached, you can open imported books offline and listen using offline voices installed on your device. Built-in voices vary by device and browser. Select and preview them in Settings. PDF and FB2 are unsupported. Complex EPUB layouts are simplified for read-aloud playback. Playback with a locked phone depends on the operating system.

### Run locally

```bash
npm install
npm run dev           # http://localhost:5180
npm run build         # output in dist/
npm run preview       # preview the production build
npm run dev:worker    # Cloudflare Worker, http://localhost:8796
```

Service workers and PWA installation require HTTPS or localhost. For the local library and device voices, you can host `dist/` on any static site. Cloud voices, accounts, and sync require the Worker API. Browsers keep local libraries separate for each site origin, so use the same URL each time.

### Cloud voices and sync

- **Cloud playback** calls the Microsoft speech service through a same-origin Worker. `/api/tts` returns an MP3 for the current sentence and `/api/voices` lists available voices. The player fetches the next sentence in advance and controls playback speed in the browser.
- **Single-user account** setup happens on first registration. The reader always loads books from local IndexedDB. After sign-in, progress, bookmarks, speech settings, and original book files sync in the background. On a new device, you can download a book from the cloud library and parse it locally. The upload limit is 50 MB per book.
- **Sync rules** use timestamps to resolve progress and settings. Bookmarks merge by ID, including deletion records. Progress is saved when the reading position changes. If reimporting changes sentence positions, the reader looks for the opening text of the saved sentence nearby. Changes sync after about 15 seconds, with an immediate attempt when the page goes into the background or closes.

### Project structure

- `src/lib/` handles imports, ebook parsing, sentence segmentation, Chinese and English text segmentation, IndexedDB, speech, and sync.
- `src/hooks/usePlayer.ts` manages playback state, chapter loading, sleep timers, and reading progress.
- `src/components/` contains the library, reader, player controls, and settings.
- `worker/` provides cloud speech, authentication, sync, and R2-backed book storage.

Imports split text into sentences and store it by chapter. Playback, highlighting, click-to-seek, and progress share the same sentence positions. The table of contents is stored with book metadata, so the reader can show it without loading the whole book.

### Testing and deployment

| Command | Coverage |
| --- | --- |
| `npm test` | Runs parsing, cloud speech protocol, browser UI, and playback control tests. |
| `npm run test:parse` | Ebook parsing, sentence splitting, and Chinese and English text segmentation. |
| `npm run test:edgetts` | Cloud speech protocol and synthesis. |
| `npm run test:ui` / `npm run test:tts` | Import, navigation, saved progress, PWA behavior, and playback state. |
| `npm run test:cloudstack` | Runs `test:sync`, `test:devices`, and `test:cloud` for sync, two-device behavior, and cloud voices. |

Run the app before UI and playback tests, or point `APP_URL` at a test instance. For cloud integration tests, build the app and start the local Worker first. Browser scripts use `/usr/bin/google-chrome`. Device-voice tests use a simulated speech engine. To hear the installed voices, try them on a device.

For a full deployment, configure the Cloudflare Worker, static assets, and R2 using [wrangler.jsonc](wrangler.jsonc). Create the `audiobook-reader` R2 bucket and set `AUTH_SECRET` as a Worker secret. For local development, put it in `.dev.vars`. The [GitHub Actions workflow](.github/workflows/deploy.yml) uses Node.js 22 to run parser tests and build on pushes to `main`. Adding `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` enables deployment via Wrangler.
