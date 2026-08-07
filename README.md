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
| 朗读 | 两套引擎可切换：系统自带音色（离线）与云端微软神经音色；播放 / 暂停 / 上一句 / 下一句 / 上一章 / 下一章 |
| 中英混读 | 同一句内按语种切段，中文段用中文音色、英文段用英文音色，中英音色可分别指定 |
| 高亮 | 当前朗读句高亮，自动滚动到视野中央；点击任意句子即可从那里开始读 |
| 定时关闭 | 15/30/45/60 分钟，或「读完本章」 |
| 进度 | 章节 + 句子级进度自动保存，重开浏览器接着读；书架显示百分比与「继续阅读」 |
| 书签 | 任意位置加书签，侧栏可跳转 / 删除 |
| 外观 | 白天 / 羊皮纸 / 夜间三套主题，字号与行距可调 |
| PWA | manifest + Service Worker 离线壳，可安装到桌面 / 主屏 |
| 快捷键 | 空格播放暂停，← → 上下句，PageUp/PageDown 翻章，Esc 关侧栏 |

## 云端神经音色

系统自带音色在不少设备上很机械。设置面板可以切到「云端神经音色」，改用微软 Edge 朗读的
神经音色（晓晓 / 云希 / 云健等 14 个中文音色），音质接近真人，且所有设备表现一致。

链路是 **浏览器 → 本站 Worker → 微软**。Worker 跑在 Cloudflare 边缘，出站不受访问者所在
网络限制；接口与页面同源，没有跨域问题。免费，不需要任何 API key。

```
GET /api/tts?text=<一句话>&zh=<中文音色>&en=<英文音色>   → audio/mpeg
GET /api/voices                                        → 可用音色列表
```

实现要点：

- **协议**：Edge 朗读用的是 WebSocket，连接要带 `Sec-MS-GEC` 令牌（Windows 文件时间取 5
  分钟整、乘 1e7、拼上固定 token 后 SHA-256）。实现在 `worker/edge-tts.ts`，与运行时无关，
  Worker 和 Node 共用，`npm run test:edgetts` 会跟官方 Python 实现交叉验证令牌是否一致。
- **中英混排**：仍按语种切段，各段用各自音色，多段共用一条 WebSocket，服务端把 MP3 拼成
  一段返回。前端拿到的仍是「一句一个音频」，高亮和进度逻辑完全不用改。
- **语速在前端用 `playbackRate` 调**，不进合成参数。这样同一句无论几倍速都共用一份缓存，
  调速也是瞬时生效。注意 `<audio>` 加载新资源时会把 `playbackRate` 重置回
  `defaultPlaybackRate`，两个都要设。
- **缓存**：Worker 侧用 Cache API 按「文本+音色」缓存 30 天，浏览器侧靠 `immutable` 响应头
  缓存。实测二次请求 1.35s → 0.03s。重读、多人读同一本书都不会重复合成。
- **预取**：朗读第 N 句时后台 fetch 第 N+1 句，换句无缝。

离线场景（Service Worker 已缓存应用壳但没网）自动退化——切回系统音色即可继续朗读。

## 账号与云端同步

**不登录时一切照旧**：完全本地、离线可用、书不出本机。登录只是额外开一层后台对账，
本地 IndexedDB 始终是阅读时的数据源。

登录后同步的是**阅读进度、书签、朗读设置、以及书籍原文件**。换新设备只需登录，
书架会列出云端书目，点一下即下载到本机——不用再手动传一次文件。

- **单用户**：第一次设置的用户名密码即为唯一账号，之后注册关闭，不会被人抢注。
- **密码不出浏览器**：客户端跑 60 万次 PBKDF2（OWASP 建议值）派生出密钥再发送，
  服务端只对它再做一次 SHA-256 存起来。免费版 Worker 每请求只有 10ms CPU，
  跑不动这个迭代次数，所以 KDF 必须放客户端；安全性不打折——数据库泄露时攻击者
  拿到的是 `SHA256(dk)`，要还原密码仍得跑满那 60 万次。
- **会话**：HMAC 签名的 HttpOnly Cookie，有效期 90 天，服务端不存任何会话状态。
- **存储**：全部放 R2，不用 D1。按书分文件（`state/<hash>.json`），
  两台设备同时改不同的书永远不会互相覆盖。

书以**文件内容的 SHA-256** 作为跨设备 id：同一本书在任何设备上算出来都一样，
换个文件名也认得出，重复导入自动识别。

### 书籍文件

```
PUT    /api/books/<hash>   上传原文件
GET    /api/books/<hash>   下载
DELETE /api/books/<hash>
```

- **内容寻址 + 秒传**：key 就是文件的 SHA-256，服务端发现已存在直接返回，不重复上传。
- **完整性校验交给 R2**：`bucket.put(key, body, { sha256: hash })` 让 R2 自己核对摘要。
  我们自己算 SHA-256 会超出免费版 10ms 的 CPU 限制。
- **服务端不存章节和封面**，只存原文件。换设备时下载原文件在本地重新解析——
  解析逻辑只有一份，不会出现两端算出不同句子的情况。
- 单本上限 50 MB（Workers 免费版请求体上限 100 MB）。

上传时机：每次同步后，把云端还没有原文件的本地书逐本传上去，单本失败不影响其它书。

### 合并规则

| 数据 | 规则 |
| --- | --- |
| 进度 | 后写胜出（比 `updatedAt`） |
| 书签 | 按 id 取并集；删除留**墓碑**，否则会被别的设备同步回来 |
| 设置 | 后写胜出 |

### 两个容易踩的坑

**进度不能在打开书时就写。** 阅读器一挂载就写 `{第0章第0句, 当前时间}` 的话，
这条"用户根本没读"的假进度会以最新时间戳盖掉另一台设备上的真实进度。
所以只有位置**真的被用户或播放改动过**才落盘。

**句序号会漂移。** 进度存的是"第 N 章第 M 句"，而 M 依赖 `segment.ts` 的分句结果——
改分句规则或换设备重新解析都可能让它对不上。所以进度里额外存了当前句的前 20 个字符，
加载时比对不上就在附近 ±30 句内搜锚点。

### 同步时机

改动后攒 15 秒再发，另加切后台（`visibilitychange`）和关页面（`pagehide`）时立刻冲一次。
不是每翻一句就打一次网络。

### 部署所需

`wrangler.jsonc` 里绑了 R2 桶 `audiobook-reader`（需先在 Cloudflare 后台建好），
另需一个加密变量 `AUTH_SECRET` 用于给会话 Cookie 签名。本地开发把它写进 `.dev.vars`。

## 架构

```
worker/
  index.ts     Cloudflare Worker：/api/tts、/api/voices、/api/auth/*、/api/sync
  edge-tts.ts  Edge 朗读的协议实现（令牌、SSML、帧解析），运行时无关
  auth.ts      单用户认证：凭据摘要、HMAC 会话 Cookie
  store.ts     R2 存储层与同步合并
src/
  lib/
    epub.ts      解 zip → container.xml → OPF → spine/nav/NCX → 逐章抽块
    txt.ts       编码嗅探 + 章节识别 + 分段
    segment.ts   分句 & 中英语种切分（朗读粒度的基础）
    tts.ts       Speaker：系统音色，按句朗读、语种切段、异常兜底
    remoteTts.ts RemoteSpeaker：云端音色，单 audio 元素 + 预取 + playbackRate 变速
    cloud.ts     云端接口客户端（含客户端 PBKDF2）
    cloudTypes.ts / cloudMerge.ts  同步的数据形状与合并规则（前后端共用，可单测）
    sync.ts      同步引擎：采集本地 → 推拉 → 回写，含节流与冲刷时机
    hash.ts      文件内容 SHA-256，跨设备书籍 id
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
npm run test          # 前四套一起跑
npm run test:parse    # Node + jsdom：分句、中英切分、EPUB/TXT 解析（含 GBK）
npm run test:edgetts  # Node：edge-tts 协议实现，令牌与官方 Python 实现交叉验证 + 真实合成
npm run test:ui       # 无头 Chrome：导入 → 阅读 → 跳转 → 进度持久化 → 响应式 → PWA/离线
npm run test:tts      # 无头 Chrome + 打桩语音引擎：自动推进、暂停/继续、音色切换、连读、定时
npm run test:cloud    # 无头 Chrome + 真实 Worker：云端音色端到端（需 npm run dev:worker）

npm run test:cloudstack  # 需要 npm run dev:worker：账号/同步接口 + 双设备端到端 + 云端音色
npm run test:sync        # 账号与同步接口（合并、墓碑、越权、路径穿越）
npm run test:devices     # 两个浏览器实例模拟两台设备，验证进度与书签真的收敛
```

`test:sync` 会注册账号并写入数据，脚本内置了防呆——只允许打本地地址。

`test:ui` / `test:tts` 需要先起服务（`npm run build && npm run preview`，或设 `APP_URL`
指向已部署的地址；线上跑会额外验证 Service Worker 与离线）。`test:cloud` 需要
`npm run dev:worker` 起本地 Worker（默认 8790 端口），它会真的调微软合成再真的播出来。
全部依赖本机 `/usr/bin/google-chrome`；外网要走代理时设 `PROXY=http://127.0.0.1:3128`。

无头 Chrome 没有系统语音引擎，所以「系统自带」那条路的状态机是用打桩的 `speechSynthesis`
验证的——真实音色听感仍需在装有中文语音包的设备上试听。云端音色那条路是真实音频，
端到端验证过。

## 线上地址

**https://read.lessonwill.xyz** —— 主力地址，`wrangler.jsonc` 里配了自定义域。

`*.workers.dev` 那个地址仍可用，但**在中国大陆部分网络被封**：实测 DNS 被投毒（解析到
Facebook 的地址段）且带 `workers.dev` 的 SNI 会被 RST。封锁是按域名字符串命中的，不是封
Cloudflare 的 IP——同一个 CF IP 换成别的 SNI 握手正常，所以换自定义域就能绕开。

> 两个地址是**不同的 origin**，浏览器 IndexedDB 按 origin 隔离，书和进度不互通。固定用一个。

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
