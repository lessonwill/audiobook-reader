var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/lib/segment.ts
var RE_CJK = /[㐀-䶿一-鿿豈-﫿぀-ヿ]/;
var RE_LETTER = /[A-Za-zÀ-ɏ]/;
function charLang(c) {
  if (RE_CJK.test(c)) return "zh";
  if (RE_LETTER.test(c)) return "en";
  return null;
}
__name(charLang, "charLang");
function detectLang(s) {
  let zh = 0;
  let en = 0;
  for (const c of s) {
    const l = charLang(c);
    if (l === "zh") zh++;
    else if (l === "en") en++;
  }
  return zh > 0 && zh * 3 >= en ? "zh" : en > 0 ? "en" : "zh";
}
__name(detectLang, "detectLang");
function splitLangRuns(sentence) {
  const chars = [...sentence];
  const runs = [];
  let cur = null;
  let buf = "";
  for (const c of chars) {
    const l = charLang(c);
    if (l === null) {
      buf += c;
      continue;
    }
    if (cur === null) {
      cur = l;
      buf += c;
    } else if (l === cur) {
      buf += c;
    } else {
      runs.push({ text: buf, lang: cur });
      cur = l;
      buf = c;
    }
  }
  if (buf) {
    if (cur === null) {
      if (runs.length) runs[runs.length - 1].text += buf;
      else runs.push({ text: buf, lang: detectLang(sentence) });
    } else {
      runs.push({ text: buf, lang: cur });
    }
  }
  if (runs.length <= 1) return runs;
  const out = [];
  for (const r of runs) {
    const letters = (r.text.match(/[A-Za-z]/g) ?? []).length;
    const weak = r.lang === "en" && letters < 2;
    const prev = out[out.length - 1];
    if (prev && (prev.lang === r.lang || weak)) {
      prev.text += r.text;
    } else {
      out.push({ ...r });
    }
  }
  return out.filter((r) => r.text.trim().length > 0);
}
__name(splitLangRuns, "splitLangRuns");

// worker/auth.ts
var enc = new TextEncoder();
var SESSION_COOKIE = "ab_session";
var SESSION_DAYS = 90;
function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
__name(b64url, "b64url");
function fromB64url(s) {
  const pad = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(pad + "=".repeat((4 - pad.length % 4) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
__name(fromB64url, "fromB64url");
function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(hex, "hex");
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
__name(timingSafeEqual, "timingSafeEqual");
function randomHex(bytes = 16) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
__name(randomHex, "randomHex");
async function credentialDigest(derivedKeyHex, salt) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(`${derivedKeyHex}:${salt}`)));
}
__name(credentialDigest, "credentialDigest");
async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
}
__name(hmacKey, "hmacKey");
async function signSession(payload, secret) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body));
  return `${body}.${b64url(new Uint8Array(sig))}`;
}
__name(signSession, "signSession");
async function verifySession(token, secret) {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expect = b64url(
    new Uint8Array(
      await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body))
    )
  );
  if (!timingSafeEqual(sig, expect)) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}
__name(verifySession, "verifySession");
function sessionCookie(token) {
  const maxAge = SESSION_DAYS * 24 * 3600;
  return `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}
__name(sessionCookie, "sessionCookie");
function clearCookie() {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}
__name(clearCookie, "clearCookie");
function readCookie(req, name) {
  const raw = req.headers.get("Cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}
__name(readCookie, "readCookie");
function sessionExpiry() {
  return Date.now() + SESSION_DAYS * 24 * 3600 * 1e3;
}
__name(sessionExpiry, "sessionExpiry");

// src/lib/cloudMerge.ts
function mergeSettings(a, b) {
  if (!a) return b;
  if (!b) return a;
  return b.updatedAt > a.updatedAt ? b : a;
}
__name(mergeSettings, "mergeSettings");
function mergeBookmarks(a, b) {
  const out = /* @__PURE__ */ new Map();
  for (const m of [...a, ...b]) {
    const cur = out.get(m.id);
    if (!cur) {
      out.set(m.id, m);
      continue;
    }
    const stamp = /* @__PURE__ */ __name((x) => Math.max(x.createdAt, x.deletedAt ?? 0), "stamp");
    if (stamp(m) > stamp(cur)) out.set(m.id, m);
  }
  return [...out.values()].sort((x, y) => y.createdAt - x.createdAt);
}
__name(mergeBookmarks, "mergeBookmarks");
function mergeBookState(local, remote) {
  if (!local) return remote;
  if (!remote) return local;
  const meta = remote.metaUpdatedAt > local.metaUpdatedAt ? { meta: remote.meta, metaUpdatedAt: remote.metaUpdatedAt } : { meta: local.meta, metaUpdatedAt: local.metaUpdatedAt };
  meta.meta = { ...meta.meta, uploaded: local.meta.uploaded || remote.meta.uploaded };
  const progress = !local.progress ? remote.progress : !remote.progress ? local.progress : remote.progress.updatedAt > local.progress.updatedAt ? remote.progress : local.progress;
  return {
    hash: local.hash,
    ...meta,
    progress,
    bookmarks: mergeBookmarks(local.bookmarks, remote.bookmarks),
    bookmarksUpdatedAt: Math.max(local.bookmarksUpdatedAt, remote.bookmarksUpdatedAt)
  };
}
__name(mergeBookState, "mergeBookState");
function stateChanged(before, after) {
  if (!before) return true;
  return JSON.stringify(before) !== JSON.stringify(after);
}
__name(stateChanged, "stateChanged");

// worker/store.ts
var KEY = {
  user: "auth/user.json",
  settings: "settings.json",
  state: /* @__PURE__ */ __name((hash) => `state/${hash}.json`, "state"),
  book: /* @__PURE__ */ __name((hash) => `books/${hash}`, "book")
};
var STATE_PREFIX = "state/";
async function readJson(bucket, key) {
  const obj = await bucket.get(key);
  if (!obj) return null;
  try {
    return await obj.json();
  } catch {
    return null;
  }
}
__name(readJson, "readJson");
async function writeJson(bucket, key, value) {
  await bucket.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: "application/json; charset=utf-8" }
  });
}
__name(writeJson, "writeJson");
function validHash(h) {
  return /^[0-9a-f]{64}$/.test(h);
}
__name(validHash, "validHash");
var MAX_BOOK_BYTES = 50 * 1024 * 1024;
async function markUploaded(bucket, hash) {
  const key = KEY.state(hash);
  const state = await readJson(bucket, key);
  if (!state) return;
  if (state.meta.uploaded) return;
  await writeJson(bucket, key, {
    ...state,
    meta: { ...state.meta, uploaded: true },
    metaUpdatedAt: Date.now()
  });
}
__name(markUploaded, "markUploaded");
async function listStateKeys(bucket) {
  const keys = [];
  let cursor;
  do {
    const page = await bucket.list({ prefix: STATE_PREFIX, cursor });
    for (const o of page.objects) keys.push(o.key);
    cursor = page.truncated ? page.cursor : void 0;
  } while (cursor);
  return keys;
}
__name(listStateKeys, "listStateKeys");
async function sync(bucket, payload) {
  let settings = await readJson(bucket, KEY.settings);
  if (payload.settings) {
    const merged = mergeSettings(settings, payload.settings);
    if (merged && JSON.stringify(merged) !== JSON.stringify(settings)) {
      await writeJson(bucket, KEY.settings, merged);
    }
    settings = merged;
  }
  const touched = /* @__PURE__ */ new Set();
  for (const incoming of payload.books ?? []) {
    if (!validHash(incoming.hash)) continue;
    const key = KEY.state(incoming.hash);
    const existing = await readJson(bucket, key);
    const merged = mergeBookState(existing, incoming);
    if (merged && stateChanged(existing, merged)) await writeJson(bucket, key, merged);
    touched.add(incoming.hash);
  }
  const books = [];
  for (const key of await listStateKeys(bucket)) {
    const s = await readJson(bucket, key);
    if (s) books.push(s);
  }
  return { settings, books, serverTime: Date.now() };
}
__name(sync, "sync");

// worker/edge-tts.ts
var TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
var BASE = "speech.platform.bing.com/consumer/speech/synthesize/readaloud";
var CHROMIUM_VERSION = "143.0.3650.75";
var SEC_MS_GEC_VERSION = `1-${CHROMIUM_VERSION}`;
var WIN_EPOCH = 11644473600n;
var WSS_HEADERS = {
  Pragma: "no-cache",
  "Cache-Control": "no-cache",
  Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
  "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0`,
  "Accept-Language": "en-US,en;q=0.9"
};
function hex2(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}
__name(hex2, "hex");
async function generateSecMsGec(nowMs = Date.now()) {
  let ticks = BigInt(Math.floor(nowMs / 1e3)) + WIN_EPOCH;
  ticks -= ticks % 300n;
  ticks *= 10000000n;
  const data = new TextEncoder().encode(`${ticks}${TRUSTED_CLIENT_TOKEN}`);
  return hex2(await crypto.subtle.digest("SHA-256", data));
}
__name(generateSecMsGec, "generateSecMsGec");
function uuid() {
  return crypto.randomUUID().replace(/-/g, "");
}
__name(uuid, "uuid");
async function buildWssUrl(nowMs = Date.now()) {
  const gec = await generateSecMsGec(nowMs);
  return `wss://${BASE}/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&ConnectionId=${uuid()}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
}
__name(buildWssUrl, "buildWssUrl");
function voiceListUrl() {
  return `https://${BASE}/voices/list?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}`;
}
__name(voiceListUrl, "voiceListUrl");
function ts() {
  return (/* @__PURE__ */ new Date()).toUTCString().replace("GMT", "GMT+0000 (Coordinated Universal Time)");
}
__name(ts, "ts");
function speechConfigMessage() {
  return `X-Timestamp:${ts()}\r
Content-Type:application/json; charset=utf-8\r
Path:speech.config\r
\r
{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r
`;
}
__name(speechConfigMessage, "speechConfigMessage");
function escapeXml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
__name(escapeXml, "escapeXml");
function rateToPercent(rate) {
  const pct = Math.round((rate - 1) * 100);
  return `${pct >= 0 ? "+" : ""}${pct}%`;
}
__name(rateToPercent, "rateToPercent");
function volumeToPercent(volume) {
  const pct = Math.round((Math.min(Math.max(volume, 0), 1) - 1) * 100);
  return `${pct >= 0 ? "+" : ""}${pct}%`;
}
__name(volumeToPercent, "volumeToPercent");
function pitchToHz(pitch) {
  const hz = Math.round((pitch - 1) * 50);
  return `${hz >= 0 ? "+" : ""}${hz}Hz`;
}
__name(pitchToHz, "pitchToHz");
function ssmlMessage(text, opt) {
  const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='${opt.voice}'><prosody pitch='${opt.pitch}' rate='${opt.rate}' volume='${opt.volume}'>${escapeXml(text)}</prosody></voice></speak>`;
  return `X-RequestId:${uuid()}\r
Content-Type:application/ssml+xml\r
X-Timestamp:${ts()}Z\r
Path:ssml\r
\r
` + ssml;
}
__name(ssmlMessage, "ssmlMessage");
function textFramePath(frame) {
  const end = frame.indexOf("\r\n\r\n");
  const head = end < 0 ? frame : frame.slice(0, end);
  const m = head.match(/(?:^|\r\n)Path:([^\r\n]+)/);
  return m ? m[1].trim() : "";
}
__name(textFramePath, "textFramePath");
function isBlob(data) {
  return typeof data === "object" && data !== null && typeof data.arrayBuffer === "function" && !ArrayBuffer.isView(data) && !(data instanceof ArrayBuffer);
}
__name(isBlob, "isBlob");
async function toBytes(data) {
  if (isBlob(data)) return new Uint8Array(await data.arrayBuffer());
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}
__name(toBytes, "toBytes");
async function parseBinaryFrame(data) {
  const bytes = await toBytes(data);
  if (bytes.length < 2) return { path: "", audio: new Uint8Array(0) };
  const headerLength = bytes[0] << 8 | bytes[1];
  const header = new TextDecoder().decode(bytes.subarray(2, 2 + headerLength));
  const m = header.match(/(?:^|\r\n)Path:([^\r\n]+)/);
  return {
    path: m ? m[1].trim() : "",
    audio: bytes.subarray(2 + headerLength)
  };
}
__name(parseBinaryFrame, "parseBinaryFrame");
function concatAudio(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
__name(concatAudio, "concatAudio");
function synthesize(socket, runs, opt) {
  const timeoutMs = opt.timeoutMs ?? 2e4;
  const prosody = {
    rate: rateToPercent(opt.rate),
    pitch: pitchToHz(opt.pitch),
    volume: volumeToPercent(opt.volume)
  };
  return new Promise((resolve, reject) => {
    const chunks = [];
    let index = 0;
    let settled = false;
    const timer = setTimeout(() => fail(new Error("\u8BED\u97F3\u5408\u6210\u8D85\u65F6")), timeoutMs);
    const finish = /* @__PURE__ */ __name(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
      }
      if (!chunks.length) reject(new Error("\u6CA1\u6709\u6536\u5230\u97F3\u9891\u6570\u636E"));
      else resolve(concatAudio(chunks));
    }, "finish");
    const fail = /* @__PURE__ */ __name((err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    }, "fail");
    const sendNext = /* @__PURE__ */ __name(() => {
      if (index >= runs.length) {
        finish();
        return;
      }
      const run = runs[index++];
      socket.send(ssmlMessage(run.text, { ...prosody, voice: run.voice }));
    }, "sendNext");
    let queue = Promise.resolve();
    const handle = /* @__PURE__ */ __name(async (data) => {
      if (settled) return;
      if (typeof data === "string") {
        if (textFramePath(data) === "turn.end") sendNext();
        return;
      }
      const { path, audio } = await parseBinaryFrame(data);
      if (path === "audio" && audio.length) chunks.push(audio);
    }, "handle");
    socket.onMessage((data) => {
      queue = queue.then(() => handle(data)).catch(fail);
    });
    socket.onClose(() => {
      queue = queue.then(() => finish()).catch(fail);
    });
    socket.onError((err) => fail(err));
    socket.send(speechConfigMessage());
    sendNext();
  });
}
__name(synthesize, "synthesize");

// worker/index.ts
var AUDIO_CACHE_SECONDS = 60 * 60 * 24 * 30;
var VOICE_CACHE_SECONDS = 60 * 60 * 24;
var MAX_TEXT = 400;
var ALLOWED_VOICE = /^[a-z]{2}-[A-Za-z-]+Neural$/;
var CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};
function bad(message, status = 400) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS }
  });
}
__name(bad, "bad");
async function connect() {
  const url = (await buildWssUrl()).replace(/^wss:/, "https:");
  const res = await fetch(url, {
    headers: { ...WSS_HEADERS, Upgrade: "websocket" }
  });
  const ws = res.webSocket;
  if (!ws) throw new Error(`\u5EFA\u7ACB\u8BED\u97F3\u8FDE\u63A5\u5931\u8D25\uFF1AHTTP ${res.status}`);
  ws.accept();
  return {
    send: /* @__PURE__ */ __name((d) => ws.send(d), "send"),
    close: /* @__PURE__ */ __name(() => {
      try {
        ws.close();
      } catch {
      }
    }, "close"),
    onMessage: /* @__PURE__ */ __name((cb) => ws.addEventListener(
      "message",
      (e) => cb(e.data)
    ), "onMessage"),
    onClose: /* @__PURE__ */ __name((cb) => ws.addEventListener("close", () => cb()), "onClose"),
    onError: /* @__PURE__ */ __name((cb) => ws.addEventListener("error", (e) => cb(e)), "onError")
  };
}
__name(connect, "connect");
async function handleTts(req, ctx) {
  const url = new URL(req.url);
  const text = (url.searchParams.get("text") ?? "").trim();
  const zh = url.searchParams.get("zh") ?? "zh-CN-XiaoxiaoNeural";
  const en = url.searchParams.get("en") ?? "en-US-AriaNeural";
  if (!text) return bad("\u7F3A\u5C11 text \u53C2\u6570");
  if (text.length > MAX_TEXT) return bad(`\u6587\u672C\u8FC7\u957F\uFF08\u4E0A\u9650 ${MAX_TEXT} \u5B57\uFF09`);
  if (!ALLOWED_VOICE.test(zh) || !ALLOWED_VOICE.test(en)) return bad("\u97F3\u8272\u540D\u4E0D\u5408\u6CD5");
  const cacheKey = new Request(
    `https://tts-cache.internal/v1?${new URLSearchParams({ text, zh, en })}`
  );
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) {
    const res2 = new Response(hit.body, hit);
    res2.headers.set("X-Cache", "HIT");
    return res2;
  }
  const runs = splitLangRuns(text).map((r) => ({
    text: r.text,
    voice: r.lang === "zh" ? zh : en
  }));
  if (!runs.length) return bad("\u6CA1\u6709\u53EF\u6717\u8BFB\u7684\u5185\u5BB9");
  let audio;
  try {
    audio = await synthesize(await connect(), runs, { rate: 1, pitch: 1, volume: 1 });
  } catch (e) {
    return bad(`\u8BED\u97F3\u5408\u6210\u5931\u8D25\uFF1A${e.message}`, 502);
  }
  const res = new Response(audio, {
    headers: {
      "Content-Type": "audio/mpeg",
      "Content-Length": String(audio.length),
      "Cache-Control": `public, max-age=${AUDIO_CACHE_SECONDS}, immutable`,
      "X-Cache": "MISS",
      ...CORS
    }
  });
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}
__name(handleTts, "handleTts");
async function handleVoices(ctx) {
  const cacheKey = new Request("https://tts-cache.internal/voices/v1");
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  const upstream = await fetch(voiceListUrl(), {
    headers: {
      ...WSS_HEADERS,
      "Sec-MS-GEC": await generateSecMsGec(),
      "Sec-MS-GEC-Version": "1-143.0.3650.75"
    }
  });
  if (!upstream.ok) return bad(`\u62C9\u53D6\u97F3\u8272\u5217\u8868\u5931\u8D25\uFF1AHTTP ${upstream.status}`, 502);
  const all = await upstream.json();
  const voices = all.filter((v) => v.Locale.startsWith("zh-") || v.Locale.startsWith("en-")).map((v) => ({
    name: v.ShortName,
    locale: v.Locale,
    lang: v.Locale.startsWith("zh-") ? "zh" : "en",
    gender: v.Gender === "Female" ? "\u5973" : "\u7537",
    label: v.ShortName.split("-").slice(2).join("-").replace(/Neural$/, ""),
    tags: v.VoiceTag?.VoicePersonalities ?? []
  }));
  const res = new Response(JSON.stringify({ voices }), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${VOICE_CACHE_SECONDS}`,
      ...CORS
    }
  });
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}
__name(handleVoices, "handleVoices");
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extra }
  });
}
__name(json, "json");
var slowDown = /* @__PURE__ */ __name(() => new Promise((r) => setTimeout(r, 600)), "slowDown");
function configError(env) {
  if (!env.AUTH_SECRET) {
    return json(
      {
        error: "\u670D\u52A1\u7AEF\u6CA1\u6709\u914D\u7F6E AUTH_SECRET\u3002\u8BF7\u5728 Cloudflare \u63A7\u5236\u53F0 Workers & Pages \u2192 audiobook-reader \u2192 Settings \u2192 Variables and Secrets \u6DFB\u52A0\u4E00\u4E2A\u7C7B\u578B\u4E3A Secret \uFF08\u52A0\u5BC6\uFF09\u7684\u53D8\u91CF AUTH_SECRET\u3002\u6CE8\u610F\u5FC5\u987B\u662F Secret\uFF0C\u660E\u6587 Variable \u4F1A\u5728\u4E0B\u6B21\u90E8\u7F72\u65F6\u88AB\u8986\u76D6\u6389\u3002"
      },
      500
    );
  }
  if (!env.BUCKET) {
    return json({ error: "\u670D\u52A1\u7AEF\u6CA1\u6709\u7ED1\u5B9A R2 \u6876\uFF08BUCKET\uFF09" }, 500);
  }
  return null;
}
__name(configError, "configError");
async function guarded(fn) {
  try {
    return await fn();
  } catch (e) {
    return json({ error: `\u670D\u52A1\u7AEF\u51FA\u9519\uFF1A${e.message}` }, 500);
  }
}
__name(guarded, "guarded");
var VALID_USERNAME = /^[A-Za-z0-9_.@-]{2,64}$/;
var VALID_DK = /^[0-9a-f]{64}$/;
async function currentUser(req, env) {
  const payload = await verifySession(readCookie(req, SESSION_COOKIE), env.AUTH_SECRET);
  return payload?.user ?? null;
}
__name(currentUser, "currentUser");
async function handleAuth(req, env, path) {
  if (path === "/api/auth/status") {
    const stored2 = await readJson(env.BUCKET, KEY.user);
    const status = {
      registered: !!stored2,
      user: await currentUser(req, env)
    };
    return json(status);
  }
  if (path === "/api/auth/logout") {
    return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });
  }
  if (path !== "/api/auth/register" && path !== "/api/auth/login") {
    return json({ error: "\u63A5\u53E3\u4E0D\u5B58\u5728" }, 404);
  }
  if (req.method !== "POST") return json({ error: "\u53EA\u652F\u6301 POST" }, 405);
  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "\u8BF7\u6C42\u4F53\u4E0D\u662F\u5408\u6CD5 JSON" }, 400);
  }
  const username = (body.username ?? "").trim();
  const dk = (body.dk ?? "").trim();
  if (!VALID_USERNAME.test(username)) return json({ error: "\u7528\u6237\u540D\u683C\u5F0F\u4E0D\u5408\u6CD5" }, 400);
  if (!VALID_DK.test(dk)) return json({ error: "\u51ED\u636E\u683C\u5F0F\u4E0D\u5408\u6CD5" }, 400);
  const stored = await readJson(env.BUCKET, KEY.user);
  if (path === "/api/auth/register") {
    if (stored) return json({ error: "\u8D26\u53F7\u5DF2\u5B58\u5728\uFF0C\u8BF7\u76F4\u63A5\u767B\u5F55" }, 409);
    const salt = randomHex(16);
    const user = {
      username,
      salt,
      digest: await credentialDigest(dk, salt),
      createdAt: Date.now()
    };
    await writeJson(env.BUCKET, KEY.user, user);
    const token2 = await signSession({ user: username, exp: sessionExpiry() }, env.AUTH_SECRET);
    return json({ user: username }, 200, { "Set-Cookie": sessionCookie(token2) });
  }
  if (!stored) {
    await slowDown();
    return json({ error: "\u8FD8\u6CA1\u6709\u8D26\u53F7\uFF0C\u8BF7\u5148\u6CE8\u518C" }, 404);
  }
  const digest = await credentialDigest(dk, stored.salt);
  if (stored.username !== username || digest !== stored.digest) {
    await slowDown();
    return json({ error: "\u7528\u6237\u540D\u6216\u5BC6\u7801\u4E0D\u5BF9" }, 401);
  }
  const token = await signSession({ user: username, exp: sessionExpiry() }, env.AUTH_SECRET);
  return json({ user: username }, 200, { "Set-Cookie": sessionCookie(token) });
}
__name(handleAuth, "handleAuth");
async function handleBook(req, env, hash) {
  const user = await currentUser(req, env);
  if (!user) return json({ error: "\u672A\u767B\u5F55" }, 401);
  if (!validHash(hash)) return json({ error: "\u4E66\u7C4D id \u4E0D\u5408\u6CD5" }, 400);
  const key = KEY.book(hash);
  if (req.method === "GET") {
    const obj = await env.BUCKET.get(key);
    if (!obj) return json({ error: "\u4E91\u7AEF\u6CA1\u6709\u8FD9\u672C\u4E66\u7684\u6587\u4EF6" }, 404);
    return new Response(obj.body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(obj.size),
        // 内容寻址，文件永不变
        "Cache-Control": "private, max-age=31536000, immutable"
      }
    });
  }
  if (req.method === "PUT") {
    const size = Number(req.headers.get("Content-Length") ?? 0);
    if (size > MAX_BOOK_BYTES) {
      return json({ error: `\u6587\u4EF6\u592A\u5927\uFF08\u4E0A\u9650 ${MAX_BOOK_BYTES / 1024 / 1024} MB\uFF09` }, 413);
    }
    if (await env.BUCKET.head(key)) {
      await markUploaded(env.BUCKET, hash);
      return json({ ok: true, deduped: true });
    }
    if (!req.body) return json({ error: "\u8BF7\u6C42\u4F53\u4E3A\u7A7A" }, 400);
    await env.BUCKET.put(key, req.body, { sha256: hash });
    await markUploaded(env.BUCKET, hash);
    return json({ ok: true, deduped: false });
  }
  if (req.method === "DELETE") {
    await env.BUCKET.delete(key);
    return json({ ok: true });
  }
  return json({ error: "\u4E0D\u652F\u6301\u7684\u65B9\u6CD5" }, 405);
}
__name(handleBook, "handleBook");
async function handleSync(req, env) {
  const user = await currentUser(req, env);
  if (!user) return json({ error: "\u672A\u767B\u5F55" }, 401);
  if (req.method !== "POST") return json({ error: "\u53EA\u652F\u6301 POST" }, 405);
  let payload;
  try {
    payload = await req.json();
  } catch {
    return json({ error: "\u8BF7\u6C42\u4F53\u4E0D\u662F\u5408\u6CD5 JSON" }, 400);
  }
  return json(await sync(env.BUCKET, payload));
}
__name(handleSync, "handleSync");
var worker_default = {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (url.pathname === "/api/tts") {
      if (req.method !== "GET") return bad("\u53EA\u652F\u6301 GET", 405);
      return handleTts(req, ctx);
    }
    if (url.pathname === "/api/voices") return handleVoices(ctx);
    const bookMatch = url.pathname.match(/^\/api\/books\/([^/]+)$/);
    if (url.pathname.startsWith("/api/auth/") || url.pathname === "/api/sync" || bookMatch) {
      const misconfigured = configError(env);
      if (misconfigured) return misconfigured;
      return guarded(() => {
        if (bookMatch) return handleBook(req, env, bookMatch[1]);
        if (url.pathname === "/api/sync") return handleSync(req, env);
        return handleAuth(req, env, url.pathname);
      });
    }
    if (url.pathname.startsWith("/api/")) return bad("\u63A5\u53E3\u4E0D\u5B58\u5728", 404);
    return env.ASSETS.fetch(req);
  }
};

// node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// node_modules/wrangler/templates/middleware/middleware-miniflare3-json-error.ts
function reduceError(e) {
  return {
    name: e?.name,
    message: e?.message ?? String(e),
    stack: e?.stack,
    cause: e?.cause === void 0 ? void 0 : reduceError(e.cause)
  };
}
__name(reduceError, "reduceError");
var jsonError = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } catch (e) {
    const error = reduceError(e);
    const body = JSON.stringify(error);
    const headers = {
      "Content-Type": "application/json",
      "MF-Experimental-Error-Stack": "true"
    };
    const encoded = encodeURIComponent(body);
    if (encoded.length <= 8192) {
      headers["MF-Experimental-Error-Stack-Payload"] = encoded;
    }
    return new Response(body, { status: 500, headers });
  }
}, "jsonError");
var middleware_miniflare3_json_error_default = jsonError;

// .wrangler/tmp/bundle-mmTjr5/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default,
  middleware_miniflare3_json_error_default
];
var middleware_insertion_facade_default = worker_default;

// node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-mmTjr5/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  middleware_loader_entry_default as default
};
//# sourceMappingURL=index.js.map
