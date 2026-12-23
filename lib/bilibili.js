/**
 * Bounded Bilibili API, media CDN downloader, and Web IM private message client.
 * Credentials are sent only to official Bilibili API hosts and never forwarded to CDNs.
 */
import crypto from 'node:crypto'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'

try {
  dns.setDefaultResultOrder('ipv4first')
} catch {}

const API_BASE = 'https://api.bilibili.com'
const VC_API_BASE = 'https://api.vc.bilibili.com'
const IM_MESSAGES_PATH = '/svr_sync/v1/svr_sync/fetch_session_msgs'
const UA = (
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
  + 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
)
const BV_RE = /^BV[0-9A-Za-z]{10}$/
const RISK_CODES = new Set([-412, -352, -799, -509, -10403])
const MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]

const DM_CODE_HINTS = {
  '-101': 'B 站登录状态失效，请更新 Cookie',
  '-111': 'CSRF 校验失败（bili_jct 无效或与 SESSDATA 不属于同一账号），请重新扫码或更新凭据',
  '-400': '私信请求参数错误',
  '10031': '私信发送过快，触发频率限制',
  '12015': '需要安全验证，请在浏览器登录养鱼账号手动确认一次',
  '21001': '私信参数无效',
  '21007': '对方隐私设置限制接收私信或存在拉黑关系',
  '21015': '触发私信安全风控，请稍后再试或检查互关关系',
  '21026': '私信文字超过长度限制',
  '21046': '双方未互相关注时在对方回复前最多只能发送 1 条打招呼私信，请让两个账号互相关注',
  '21047': '打招呼私信受限，请让养鱼账号与主人账号互相关注',
}

export class BiliError extends Error {
  constructor(message) {
    super(message)
    this.name = 'BiliError'
  }
}

export class RiskControlError extends BiliError {
  constructor(message, { uncertain = false } = {}) {
    super(message)
    this.name = 'RiskControlError'
    this.uncertain = uncertain
  }
}

export class AuthenticationError extends BiliError {
  constructor(message) {
    super(message)
    this.name = 'AuthenticationError'
  }
}

export class DmDeliveryError extends BiliError {
  constructor(message, { uncertain = false, code = null } = {}) {
    super(message)
    this.name = 'DmDeliveryError'
    this.uncertain = Boolean(uncertain)
    this.code = code
  }
}

function unescapeHtml(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
}

export function sanitizeBiliText(value, limit = 2000) {
  const stripped = String(value ?? '').replace(/<[^>]*>/g, '')
  return unescapeHtml(stripped).trim().slice(0, limit)
}

export function sanitizeDmText(value, limit = 1000) {
  if (typeof value !== 'string') return ''
  return value.slice(0, Math.max(4096, limit * 2))
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .replace(/<[^<>]{0,160}>|\[\/?INST\]|\[\/?SYS\]/giu, ' ')
    .replace(/(?:\b(?:system|assistant|developer|tool|user)\s*[:：]|［\s*\/?(?:SYSTEM|INST)\s*］)/giu, ' ')
    .replace(/\b(?:SESSDATA|bili_jct|buvid3|stt_api_key|astrbot_token|cookie|authorization)\s*[:=]\s*[^\s]+/giu, '[凭据已隐藏]')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/u, '')
}

function unsignedId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null
  const text = String(value ?? '')
  return /^(?:0|[1-9]\d{0,19})$/.test(text) ? text : null
}

const IM_INTEGER_FIELDS = new Set(['max_seqno', 'msg_seqno', 'msg_key', 'sender_uid', 'receiver_id'])

function preserveImIntegers(key, value, context) {
  return IM_INTEGER_FIELDS.has(key) && typeof value === 'number'
    ? context.source
    : value
}

export function parseDuration(value) {
  if (value === null || value === undefined || value === '') return 0
  const parts = String(value).split(':')
  if (parts.length > 3) return 0
  let total = 0
  for (const part of parts) {
    const num = Number(part)
    if (!Number.isFinite(num)) return 0
    total = total * 60 + Math.trunc(num)
  }
  return Math.max(0, total)
}

export function normalizeMediaUrl(value) {
  if (
    typeof value !== 'string'
    || !value
    || value.length > 8192
    || [...value].some(c => c.charCodeAt(0) < 32)
  ) {
    throw new BiliError('视频资源地址无效')
  }
  const normalized = value.startsWith('//') ? 'https:' + value : value
  let parsed
  try {
    parsed = new URL(normalized)
  } catch {
    throw new BiliError('视频资源地址无效')
  }
  const host = (parsed.hostname || '').toLowerCase()
  const allowedCdn = ['bilivideo.com', 'bilivideo.cn', 'hdslb.com'].some(
    domain => host === domain || host.endsWith('.' + domain),
  )
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username
    || parsed.password
    || parsed.hash
    || (parsed.port !== '' && parsed.port !== '443')
    || !allowedCdn
  ) {
    throw new BiliError('视频资源不在允许的 B 站 HTTPS CDN 范围内')
  }
  parsed.protocol = 'https:'
  parsed.port = ''
  return parsed.toString()
}

export function rfc3986Encode(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

export function signWbiParams(params, wbiKey, nowSec = Math.floor(Date.now() / 1000)) {
  const values = { ...params, wts: nowSec }
  delete values.w_rid
  const query = Object.keys(values)
    .sort()
    .map((k) => {
      const cleanVal = String(values[k]).replace(/[!'()*]/g, '')
      return `${rfc3986Encode(k)}=${rfc3986Encode(cleanVal)}`
    })
    .join('&')
  const digest = crypto.createHash('md5').update(query + wbiKey).digest('hex')
  return `${query}&w_rid=${digest}`
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 1) return ''
  const total = Math.floor(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const remainder = total % 60
  if (!hours && !remainder) return minutes + '分钟'
  return (hours ? hours + '小时' : '')
    + (minutes ? minutes + '分' : '')
    + (remainder ? remainder + '秒' : '')
}

export function buildVideo(item) {
  if (!item || typeof item !== 'object') return null
  const bvid = String(item.bvid ?? '')
  const title = sanitizeBiliText(item.title, 250)
  if (!BV_RE.test(bvid) || !title) return null
  const owner = item.owner && typeof item.owner === 'object' ? item.owner : {}
  const pages = Array.isArray(item.pages)
    ? item.pages.filter(p => p && typeof p === 'object')
    : []
  const firstPage = pages[0] || {}
  return {
    bvid,
    title,
    author: sanitizeBiliText(owner.name || item.author, 100),
    description: sanitizeBiliText(item.desc || item.description),
    duration: parseDuration(item.duration ?? item.duration_text),
    aid: parseDuration(item.aid ?? item.id),
    cid: parseDuration(firstPage.cid ?? item.cid),
    part_count: Math.max(1, pages.length, parseDuration(item.videos)),
    part_title: sanitizeBiliText(firstPage.part, 250),
    part_duration: parseDuration(firstPage.duration),
    url: `https://www.bilibili.com/video/${bvid}`,
  }
}

function extractCookieField(cookieStr, fieldName) {
  for (const part of String(cookieStr || '').split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    if (trimmed.slice(0, eq).trim().toLowerCase() === fieldName.toLowerCase()) {
      return trimmed.slice(eq + 1).trim()
    }
  }
  return ''
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function readBoundedBytes(response, maxBytes, errorMessage) {
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        throw new BiliError(errorMessage)
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks)
}

export class BilibiliClient {
  constructor({
    cookie = '',
    biliJct = '',
    buvid3 = '',
    requestInterval = 2.0,
    fetch: customFetch = null,
    dataDir = '',
  } = {}) {
    if (cookie.includes('\n') || cookie.includes('\r')) {
      throw new Error('Bilibili cookie must be a single line')
    }
    this._cookie = cookie.trim()
    this._biliJct = (biliJct || extractCookieField(this._cookie, 'bili_jct')).replace(/%2C/gi, ',').trim()
    this._buvid3 = (buvid3 || extractCookieField(this._cookie, 'buvid3')).trim()
    this._ownsFetch = customFetch === null
    this._fetch = customFetch || globalThis.fetch
    this._intervalMs = Math.max(this._ownsFetch ? 300 : 0, Number(requestInterval) * 1000)
    this._dataDir = dataDir ? path.resolve(dataDir) : ''
    this._queue = Promise.resolve()
    this._lastRequestAt = 0
    this._blockedUntil = 0
    this._wbiKey = ''
    this._wbiExpiry = 0
    this._details = new Map()
    this._refreshIndex = 0
    this._devId = ''
    this._buvidResolved = Boolean(this._buvid3)
  }

  updateCredentials({ cookie = '', biliJct = '', buvid3 = '' } = {}) {
    if (cookie.includes('\n') || cookie.includes('\r')) {
      throw new Error('Bilibili cookie must be a single line')
    }
    this._cookie = cookie.trim()
    this._biliJct = (biliJct || extractCookieField(this._cookie, 'bili_jct')).replace(/%2C/gi, ',').trim()
    this._buvid3 = (buvid3 || extractCookieField(this._cookie, 'buvid3')).trim()
    this._buvidResolved = Boolean(this._buvid3)
    this._wbiKey = ''
    this._wbiExpiry = 0
  }

  async close() {
    // Wait for any in-flight request slot to settle cleanly.
    await this._queue.catch(() => {})
  }

  _withLock(fn) {
    const run = this._queue.then(fn, fn)
    this._queue = run.then(() => {}, () => {})
    return run
  }

  _stableDevId() {
    if (this._devId) return this._devId
    if (this._dataDir) {
      const devFile = path.join(this._dataDir, 'dev_id')
      try {
        const existing = fs.readFileSync(devFile, 'utf8').trim()
        if (/^WEB-[0-9A-F-]{20,}$/i.test(existing)) {
          this._devId = existing
          return existing
        }
      } catch {}
      const generated = 'WEB-' + crypto.randomUUID().toUpperCase()
      fs.mkdirSync(this._dataDir, { recursive: true })
      fs.writeFileSync(devFile, generated + '\n', { mode: 0o600 })
      this._devId = generated
      return generated
    }
    this._devId = 'WEB-' + crypto.randomUUID().toUpperCase()
    return this._devId
  }

  _effectiveCookieHeader() {
    if (!this._cookie && !this._buvid3) return ''
    if (this._cookie && (!this._buvid3 || extractCookieField(this._cookie, 'buvid3'))) {
      return this._cookie
    }
    return this._cookie ? `${this._cookie}; buvid3=${this._buvid3}` : `buvid3=${this._buvid3}`
  }

  async _ensureBuvid3(signal) {
    if (this._buvidResolved || !this._ownsFetch) return
    this._buvidResolved = true
    try {
      const payload = await this._json(API_BASE + '/x/frontend/finger/spi', { api: true, signal, skipBuvidInit: true })
      const b3 = String(payload?.data?.b_3 ?? '').trim()
      if (b3 && !/[;\r\n]/.test(b3)) {
        this._buvid3 = b3
      }
    } catch {
      // Non-fatal: continue with configured cookie.
    }
  }

  async _throttleAndCheckBlock() {
    if (Date.now() < this._blockedUntil) {
      throw new RiskControlError('B 站风控冷却中，请 30 分钟后再试')
    }
    const elapsed = Date.now() - this._lastRequestAt
    if (elapsed < this._intervalMs) {
      await sleep(this._intervalMs - elapsed)
    }
    this._lastRequestAt = Date.now()
  }

  async _json(url, { api = true, signal, skipBuvidInit = false, im = false } = {}) {
    if (api && !skipBuvidInit && !this._buvidResolved) {
      await this._ensureBuvid3(signal)
    }
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      throw new BiliError('B 站资源地址格式错误')
    }
    const host = (parsed.hostname || '').toLowerCase()
    if (
      parsed.protocol !== 'https:'
      || parsed.username
      || parsed.password
      || (parsed.port !== '' && parsed.port !== '443')
    ) {
      throw new BiliError('拒绝不安全的 B 站资源地址')
    }
    if (api) {
      if (im ? host !== 'api.vc.bilibili.com' || parsed.pathname !== IM_MESSAGES_PATH : host !== 'api.bilibili.com') {
        throw new BiliError('拒绝非 B 站 API 地址')
      }
    } else if (!['hdslb.com', 'bilivideo.com'].some(d => host.endsWith('.' + d))) {
      throw new BiliError('字幕地址不在允许的 B 站 CDN 域名内')
    }

    const headers = {
      'User-Agent': UA,
      Referer: im ? 'https://message.bilibili.com/' : 'https://www.bilibili.com/',
    }
    const cookieHeader = api ? this._effectiveCookieHeader() : ''
    if (api && cookieHeader) {
      headers.Cookie = cookieHeader
    }

    const payload = await this._withLock(async () => {
      await this._throttleAndCheckBlock()
      let response
      try {
        response = await this._fetch(url, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: signal
            ? AbortSignal.any([AbortSignal.timeout(20000), signal])
            : AbortSignal.timeout(20000),
        })
      } catch (err) {
        if (signal?.aborted) throw err
        throw new BiliError('B 站网络请求失败或超时')
      }

      if (response.status === 412 || response.status === 429 || (api && response.status === 403)) {
        this._blockedUntil = Date.now() + 1800 * 1000
        await response.body?.cancel?.().catch(() => {})
        throw new RiskControlError(`B 站风控 HTTP ${response.status}，已暂停请求`)
      }
      if (response.status !== 200) {
        await response.body?.cancel?.().catch(() => {})
        throw new BiliError(`B 站请求失败（HTTP ${response.status}）`)
      }

      const bodyBuf = await readBoundedBytes(response, 3 * 1024 * 1024, 'B 站响应超过大小上限')
      const text = bodyBuf.toString('utf8')
      if (api && text.trimStart().startsWith('<')) {
        this._blockedUntil = Date.now() + 1800 * 1000
        throw new RiskControlError('B 站返回了非 API 页面，可能需要验证，已暂停请求')
      }
      try {
        return JSON.parse(text, im ? preserveImIntegers : undefined)
      } catch {
        throw new BiliError('B 站返回了无效 JSON')
      }
    })

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new BiliError('B 站返回的数据格式异常')
    }
    if (api) {
      const code = payload.code
      if (Number.isInteger(code) && RISK_CODES.has(code)) {
        this._blockedUntil = Date.now() + 1800 * 1000
        throw new RiskControlError(`B 站风控（code=${code}），已暂停请求`)
      }
      const anonymousNav = parsed.pathname === '/x/web-interface/nav' && code === -101
      if (code !== 0 && !anonymousNav) {
        if (code === -101 || code === -111) {
          throw new AuthenticationError('B 站登录状态失效，请更新插件中的 Cookie')
        }
        const safeCode = Number.isInteger(code) ? code : 'unknown'
        throw new BiliError(`B 站接口失败（code=${safeCode}）`)
      }
    }
    return payload
  }

  async _get(apiPath, params = {}, { signed = false, signal } = {}) {
    let query = ''
    if (signed) {
      if (!this._wbiKey || Date.now() >= this._wbiExpiry) {
        const nav = await this._json(API_BASE + '/x/web-interface/nav', { signal })
        const images = nav?.data?.wbi_img || {}
        const extractKey = (rawUrl) => {
          try {
            const p = new URL(String(rawUrl || '')).pathname
            return p.split('/').pop().split('.')[0]
          } catch {
            return String(rawUrl || '').split('/').pop().split('.')[0]
          }
        }
        const raw = extractKey(images.img_url) + extractKey(images.sub_url)
        if (raw.length !== 64) {
          throw new BiliError('B 站 WBI 签名密钥不可用')
        }
        this._wbiKey = MIXIN.map(i => raw[i]).join('').slice(0, 32)
        this._wbiExpiry = Date.now() + 600 * 1000
      }
      query = signWbiParams(params, this._wbiKey)
    } else {
      query = Object.entries(params)
        .map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(String(v))}`)
        .join('&')
    }
    const payload = await this._json(API_BASE + apiPath + (query ? '?' + query : ''), { signal })
    const data = payload.data
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new BiliError('B 站接口缺少数据')
    }
    return data
  }

  async loginStatus({ signal } = {}) {
    const payload = await this._json(API_BASE + '/x/web-interface/nav', { signal })
    const data = payload.data && typeof payload.data === 'object' ? payload.data : null
    if (!data) throw new BiliError('B 站登录状态响应无效')
    const loggedIn = payload.code === 0 && data.isLogin === true
    if (this._cookie && !loggedIn) {
      throw new AuthenticationError('B 站登录状态失效，请更新插件中的 Cookie')
    }
    return {
      logged_in: loggedIn,
      mid: loggedIn ? String(data.mid ?? '') : '',
      name: loggedIn ? sanitizeBiliText(data.uname, 100) : '',
      has_csrf: Boolean(this._biliJct),
      valid_csrf: /^[0-9a-fA-F]{32}$/.test(this._biliJct),
    }
  }

  async relationStatus(targetMid, { signal } = {}) {
    const mid = String(targetMid ?? '').trim()
    if (!/^[1-9]\d{0,19}$/.test(mid)) {
      throw new BiliError('主人 B 站 UID 格式不正确')
    }
    const data = await this._get('/x/relation', { fid: mid }, { signed: false, signal })
    const attribute = Number(data.attribute ?? 0)
    const beAttr = data.be_relation && typeof data.be_relation === 'object'
      ? Number(data.be_relation.attribute ?? 0)
      : null
    const mutual = attribute === 6
    const following = attribute === 2 || attribute === 6
    const followedBy = mutual || (beAttr !== null ? (beAttr === 2 || beAttr === 6) : null)
    const blocked = attribute === 128 || beAttr === 128
    return {
      ok: true,
      attribute,
      be_attribute: beAttr,
      mutual,
      following,
      followed_by: followedBy,
      blocked,
    }
  }

  /** Fetch a single bound user's direct conversation. A null cursor returns only its baseline. */
  async fetchSessionMessages(talkerId, { after = null, expectedSelfMid = '', signal } = {}) {
    const owner = unsignedId(talkerId)
    if (!owner || owner === '0' || (after !== null && unsignedId(after) === null)) {
      throw new BiliError('私信会话 UID 或游标无效')
    }
    if (!this._cookie) throw new AuthenticationError('未配置 B 站登录凭据')

    const me = await this.loginStatus({ signal })
    const selfMid = unsignedId(me.mid)
    if (!me.logged_in || !selfMid || selfMid === '0' || owner === selfMid) {
      throw new AuthenticationError('养鱼账号与私信接收账号必须分别绑定')
    }
    // A changed fish account has a different conversation even when the owner stays the same.
    const cursor = expectedSelfMid && expectedSelfMid !== selfMid ? null : after
    const query = new URLSearchParams({
      talker_id: owner,
      session_type: '1',
      size: cursor === null ? '1' : '100',
      sender_device_id: '1',
      build: '0',
      mobi_app: 'web',
    })
    if (cursor && cursor !== '0') query.set('begin_seqno', String(cursor))
    const payload = await this._json(VC_API_BASE + IM_MESSAGES_PATH + '?' + query, { im: true, signal })
    const maxSeqno = unsignedId(payload?.data?.max_seqno)
    if (maxSeqno === null) throw new BiliError('B 站私信响应缺少有效游标')
    if (cursor === null) return { maxSeqno, selfMid, messages: [] }

    const rows = payload.data.messages
    if (rows !== null && rows !== undefined && !Array.isArray(rows)) {
      throw new BiliError('B 站私信响应格式无效')
    }
    const messages = []
    for (const row of (rows || []).slice(0, 100)) {
      if (
        unsignedId(row?.sender_uid) !== owner
        || unsignedId(row.receiver_id) !== selfMid
        || String(row.receiver_type) !== '1'
        || String(row.msg_type) !== '1'
        || String(row.msg_status) !== '0'
      ) continue
      const seqno = unsignedId(row.msg_seqno)
      if (!seqno || BigInt(seqno) <= BigInt(cursor) || BigInt(seqno) > BigInt(maxSeqno)) continue
      if (typeof row.content !== 'string' || row.content.length > 16384) continue
      let inner
      try {
        inner = JSON.parse(row.content)
      } catch {
        continue
      }
      const text = sanitizeDmText(inner?.content)
      if (!text) continue
      const key = unsignedId(row.msg_key)
      messages.push({
        key: key && key !== '0' ? `msg:${key}` : `seq:${seqno}`,
        seqno,
        text,
      })
    }
    return { maxSeqno, selfMid, messages }
  }

  async resolveShortVideoId(shortId, { signal } = {}) {
    if (typeof shortId !== 'string' || !/^[0-9A-Za-z]{1,32}$/.test(shortId)) return ''
    return this._withLock(async () => {
      await this._throttleAndCheckBlock()
      const response = await this._fetch('https://b23.tv/' + shortId, {
        method: 'GET',
        headers: { 'User-Agent': UA },
        redirect: 'manual',
        signal: signal
          ? AbortSignal.any([AbortSignal.timeout(7000), signal])
          : AbortSignal.timeout(7000),
      })
      await response.body?.cancel?.().catch(() => {})
      const location = response.headers.get('Location')
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) return ''
      let target
      try {
        target = new URL(location)
      } catch {
        return ''
      }
      if (
        target.protocol !== 'https:' || target.port || target.username || target.password
        || !['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'].includes(target.hostname)
      ) return ''
      return target.pathname.match(/^\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/u)?.[1] || ''
    })
  }

  /**
   * Send plain text via Bilibili Web IM to the configured owner Bilibili UID.
   * Pre-dispatch errors set `uncertain = false`; post-dispatch network/receipt
   * ambiguities set `uncertain = true` so callers preserve deduplication reservations.
   */
  async sendDm(targetMid, text, { requireMutualFollow = false, signal, canSend } = {}) {
    const receiverId = String(targetMid ?? '').trim()
    if (!/^[1-9]\d{0,19}$/.test(receiverId)) {
      throw new DmDeliveryError('未配置有效的主人 B 站 UID（owner_mid）', { uncertain: false })
    }
    if (!this._cookie || !this._biliJct) {
      throw new DmDeliveryError(
        'B 站私信需要同时配置有效的 SESSDATA 与 bili_jct（可在设置页扫码登录或粘贴完整 Cookie）',
        { uncertain: false },
      )
    }
    if (!/^[0-9a-fA-F]{32}$/.test(this._biliJct)) {
      throw new DmDeliveryError(
        'bili_jct 格式无效（应为 32 位十六进制字符串），请重新扫码或核对凭据',
        { uncertain: false },
      )
    }
    const contentText = String(text ?? '').trim()
    if (!contentText) {
      throw new DmDeliveryError('私信正文不能为空', { uncertain: false })
    }
    if ([...contentText].length > 495) {
      throw new DmDeliveryError('私信内容超过 B 站单条 500 字上限', { uncertain: false })
    }

    const me = await this.loginStatus({ signal })
    if (!me.logged_in || !me.mid) {
      throw new AuthenticationError('B 站未登录或登录态已失效，无法发送私信')
    }
    if (String(me.mid) === receiverId) {
      throw new DmDeliveryError(
        '不能给自己发私信：当前登录的养鱼账号与接收私信的主人 UID 是同一个号。请用小号登录养鱼插件，将大号 UID 设为主人 UID。',
        { uncertain: false },
      )
    }

    if (requireMutualFollow) {
      const rel = await this.relationStatus(receiverId, { signal })
      if (rel.blocked) {
        throw new DmDeliveryError('双方账号存在拉黑关系，无法发送 B 站私信', { uncertain: false })
      }
      if (!rel.mutual) {
        throw new DmDeliveryError(
          `已开启互关检查，当前未互相关注（attribute=${rel.attribute}）。请让养鱼账号（${me.mid}）与主人账号（${receiverId}）互相关注后再试。`,
          { uncertain: false },
        )
      }
    }

    if (!this._buvidResolved) {
      await this._ensureBuvid3(signal)
    }
    const devId = this._stableDevId()
    const form = new URLSearchParams()
    form.set('msg[sender_uid]', String(me.mid))
    form.set('msg[receiver_id]', receiverId)
    form.set('msg[receiver_type]', '1')
    form.set('msg[msg_type]', '1')
    form.set('msg[msg_status]', '0')
    form.set('msg[timestamp]', String(Math.floor(Date.now() / 1000)))
    form.set('msg[dev_id]', devId)
    form.set('msg[content]', JSON.stringify({ content: contentText }))
    form.set('csrf', this._biliJct)
    form.set('csrf_token', this._biliJct)

    const headers = {
      'User-Agent': UA,
      Referer: 'https://message.bilibili.com/',
      Origin: 'https://message.bilibili.com',
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: this._effectiveCookieHeader(),
    }

    const payload = await this._withLock(async () => {
      await this._throttleAndCheckBlock()
      if (canSend && !canSend()) {
        throw new DmDeliveryError('私信会话设置已更改，取消本次发送', { uncertain: false })
      }
      let response
      try {
        response = await this._fetch(VC_API_BASE + '/web_im/v1/web_im/send_msg', {
          method: 'POST',
          headers,
          body: form.toString(),
          redirect: 'manual',
          signal: signal
            ? AbortSignal.any([AbortSignal.timeout(30000), signal])
            : AbortSignal.timeout(30000),
        })
      } catch (err) {
        if (signal?.aborted) throw err
        throw new DmDeliveryError('B 站私信请求网络超时或中断，发送结果不确定', { uncertain: true })
      }

      if (response.status === 412 || response.status === 429 || response.status === 403) {
        this._blockedUntil = Date.now() + 1800 * 1000
        await response.body?.cancel?.().catch(() => {})
        throw new RiskControlError(`B 站私信触发风控 HTTP ${response.status}，已暂停请求`)
      }
      if (response.status !== 200) {
        await response.body?.cancel?.().catch(() => {})
        throw new DmDeliveryError(`B 站私信接口返回 HTTP ${response.status}，发送结果不确定`, {
          uncertain: response.status < 400 || response.status >= 500,
        })
      }

      let rawText = ''
      try {
        const buf = await readBoundedBytes(response, 512 * 1024, 'B 站私信响应过大')
        rawText = buf.toString('utf8')
      } catch {
        throw new DmDeliveryError('读取 B 站私信响应中断，发送结果不确定', { uncertain: true })
      }

      if (rawText.trimStart().startsWith('<')) {
        this._blockedUntil = Date.now() + 1800 * 1000
        throw new RiskControlError('B 站私信返回了验证页面，已暂停请求', { uncertain: true })
      }
      try {
        return JSON.parse(rawText)
      } catch {
        throw new DmDeliveryError('B 站私信返回非 JSON 响应，发送结果不确定', { uncertain: true })
      }
    })

    const code = payload?.code
    if (Number.isInteger(code) && RISK_CODES.has(code)) {
      this._blockedUntil = Date.now() + 1800 * 1000
      throw new RiskControlError(`B 站私信风控（code=${code}），已暂停请求`)
    }
    if (code === 0) {
      const receipt = payload?.data?.msg_key ?? payload?.data?.msg_seqno
      if (receipt === undefined || receipt === null || String(receipt) === '') {
        throw new DmDeliveryError('B 站私信接口返回成功但缺少消息回执，保留去重占位', { uncertain: true })
      }
      return {
        ok: true,
        msgKey: String(receipt),
        senderMid: String(me.mid),
        receiverMid: receiverId,
      }
    }
    if (code === -101 || code === -111) {
      throw new AuthenticationError(DM_CODE_HINTS[String(code)])
    }
    if (!Number.isInteger(code)) {
      throw new DmDeliveryError('B 站私信响应缺少结果码，发送结果不确定', { uncertain: true })
    }
    const hint = DM_CODE_HINTS[String(code)] || `B 站私信接口拒绝发送（code=${Number.isInteger(code) ? code : 'unknown'}）`
    throw new DmDeliveryError(hint, { uncertain: false, code })
  }

  async mediaSources(bvid, { signal } = {}) {
    const video = await this.detail(bvid, { signal })
    if (!video.cid) {
      throw new BiliError('视频缺少分 P 标识，无法读取媒体')
    }
    const params = { bvid, cid: video.cid, qn: 32, fnval: 4048, fourk: 0 }
    let data = await this._get('/x/player/wbi/playurl', params, { signed: true, signal })
    if (data.is_preview || data.isPreview) {
      throw new BiliError('当前账号只能获得试看内容，无法分析完整视频')
    }
    const duration = video.part_duration || video.duration
    const mediaDuration = parseDuration(data.timelength) / 1000
    if (mediaDuration && duration && mediaDuration < duration - Math.max(5, duration * 0.01)) {
      throw new BiliError('播放地址时长不足，不能当作完整分 P 分析')
    }
    const result = {
      duration: mediaDuration || duration,
      video_url: '',
      audio_url: '',
      cid: video.cid,
      part_count: video.part_count,
      part_title: video.part_title || video.title,
      has_audio: false,
      muxed: false,
    }
    const dash = data.dash && typeof data.dash === 'object' ? data.dash : null
    if (dash) {
      const videos = Array.isArray(dash.video)
        ? dash.video.filter(item => item && typeof item === 'object')
        : []
      const audios = Array.isArray(dash.audio)
        ? dash.audio.filter(item => item && typeof item === 'object')
        : []
      if (!audios.length) {
        for (const extra of [dash.dolby, dash.flac]) {
          if (!extra || typeof extra !== 'object') continue
          if (Array.isArray(extra.audio)) {
            audios.push(...extra.audio.filter(item => item && typeof item === 'object'))
          } else if (extra.audio && typeof extra.audio === 'object') {
            audios.push(extra.audio)
          }
        }
      }
      videos.sort((a, b) => {
        const aAvc = a.codecid === 7 || String(a.codecs || '').startsWith('avc') ? 0 : 1
        const bAvc = b.codecid === 7 || String(b.codecs || '').startsWith('avc') ? 0 : 1
        if (aAvc !== bAvc) return aAvc - bAvc
        const bwDiff = parseDuration(a.bandwidth) - parseDuration(b.bandwidth)
        if (bwDiff !== 0) return bwDiff
        return parseDuration(a.height) - parseDuration(b.height)
      })
      audios.sort((a, b) => parseDuration(a.bandwidth) - parseDuration(b.bandwidth))

      for (const [items, key] of [[videos, 'video_url'], [audios, 'audio_url']]) {
        for (const item of items) {
          const urls = [item.baseUrl, item.base_url]
          const backups = item.backupUrl || item.backup_url
          if (Array.isArray(backups)) urls.push(...backups.slice(0, 3))
          for (const u of urls) {
            if (!u) continue
            try {
              result[key] = normalizeMediaUrl(u)
              break
            } catch {
              continue
            }
          }
          if (result[key]) break
        }
      }
      if (result.video_url) {
        if (audios.length && !result.audio_url) {
          throw new BiliError('音轨存在，但没有可用的安全下载地址，不能按无音轨处理')
        }
        result.has_audio = Boolean(result.audio_url)
        return result
      }
    }

    let durl = Array.isArray(data.durl) ? data.durl : []
    if (!durl.length) {
      data = await this._get('/x/player/wbi/playurl', { ...params, fnval: 1 }, { signed: true, signal })
      if (data.is_preview || data.isPreview) {
        throw new BiliError('当前账号只能获得试看内容，无法分析完整视频')
      }
      durl = Array.isArray(data.durl) ? data.durl : []
    }
    if (durl.length !== 1 || !durl[0] || typeof durl[0] !== 'object') {
      throw new BiliError('未取得完整视频流；多段 FLV 暂不支持')
    }
    const lengthSec = parseDuration(durl[0].length) / 1000
    if (lengthSec && duration && lengthSec < duration - Math.max(5, duration * 0.01)) {
      throw new BiliError('播放地址时长不足，不能当作完整分 P 分析')
    }
    result.video_url = normalizeMediaUrl(durl[0].url)
    result.audio_url = ''
    result.muxed = true
    result.has_audio = true
    return result
  }

  async downloadMedia(url, destPath, maxBytes, { signal } = {}) {
    let current = normalizeMediaUrl(url)
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 2 * 1024 ** 3) {
      throw new Error('maxBytes must be between 1 and 2 GiB')
    }
    const destination = path.resolve(destPath)
    const temporary = path.join(
      path.dirname(destination),
      `.${path.basename(destination)}.${crypto.randomUUID().replace(/-/g, '')}.part`,
    )
    const downloadAbort = AbortSignal.any([
      AbortSignal.timeout(180000),
      ...(signal ? [signal] : []),
    ])

    try {
      await this._withLock(async () => {
        for (let redirect = 0; redirect < 4; redirect += 1) {
          await this._throttleAndCheckBlock()
          let response
          try {
            response = await this._fetch(current, {
              method: 'GET',
              redirect: 'manual',
              signal: downloadAbort,
              headers: {
                'User-Agent': UA,
                Referer: 'https://www.bilibili.com/',
                'Accept-Encoding': 'identity',
              },
            })
          } catch (err) {
            if (signal?.aborted) throw err
            throw new BiliError('视频下载网络失败或超时')
          }

          if (response.status === 412 || response.status === 429) {
            this._blockedUntil = Date.now() + 1800 * 1000
            await response.body?.cancel?.().catch(() => {})
            throw new RiskControlError('B 站媒体请求触发限流，已暂停')
          }
          if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get('location') || ''
            await response.body?.cancel?.().catch(() => {})
            if (!location || redirect === 3) {
              throw new BiliError('视频资源重定向过多或无效')
            }
            current = normalizeMediaUrl(new URL(location, current).toString())
            continue
          }
          if (response.status !== 200) {
            await response.body?.cancel?.().catch(() => {})
            throw new BiliError(`视频下载失败（HTTP ${response.status}）`)
          }
          const contentType = (response.headers.get('content-type') || '').toLowerCase()
          if (contentType.includes('text/') || contentType.includes('json')) {
            await response.body?.cancel?.().catch(() => {})
            throw new BiliError('视频下载返回了非媒体内容')
          }
          const rawLength = response.headers.get('content-length')
          let expected = null
          if (rawLength !== null) {
            expected = Number(rawLength)
            if (!Number.isInteger(expected) || expected < 0) {
              await response.body?.cancel?.().catch(() => {})
              throw new BiliError('视频下载长度无效')
            }
            if (expected > maxBytes) {
              await response.body?.cancel?.().catch(() => {})
              throw new BiliError('视频资源超过下载大小上限')
            }
          }
          if (!response.body) {
            throw new BiliError('视频下载未完整完成')
          }
          const reader = response.body.getReader()
          let total = 0
          const fd = fs.openSync(temporary, 'wx')
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              total += value.byteLength
              if (total > maxBytes) {
                throw new BiliError('视频资源超过下载大小上限')
              }
              fs.writeSync(fd, Buffer.from(value))
            }
          } finally {
            try { fs.closeSync(fd) } catch {}
            await reader.cancel().catch(() => {})
          }
          if (total === 0 || (expected !== null && total !== expected)) {
            throw new BiliError('视频下载未完整完成')
          }
          fs.renameSync(temporary, destination)
          return
        }
      })
    } catch (err) {
      if (err instanceof BiliError || signal?.aborted) throw err
      throw new BiliError('视频下载文件写入或网络失败')
    } finally {
      if (fs.existsSync(temporary)) {
        try { fs.unlinkSync(temporary) } catch {}
      }
    }
  }

  async feed(mode = 'recommend', limit = 12, { signal } = {}) {
    const cap = Math.max(1, Math.min(30, Math.trunc(Number(limit) || 12)))
    let items = []
    if (mode === 'popular') {
      const data = await this._get('/x/web-interface/popular', { pn: 1, ps: cap }, { signal })
      items = Array.isArray(data.list) ? data.list : []
    } else if (mode === 'recommend') {
      this._refreshIndex += 1
      const data = await this._get(
        '/x/web-interface/wbi/index/top/feed/rcmd',
        {
          ps: cap,
          fresh_type: 3,
          fresh_idx: this._refreshIndex,
          fresh_idx_1h: this._refreshIndex,
          feed_version: 'V8',
        },
        { signed: true, signal },
      )
      items = (Array.isArray(data.item) ? data.item : []).filter(
        it => it && typeof it === 'object' && (it.goto ?? 'av') === 'av',
      )
    } else if (mode === 'dynamic') {
      if (!this._cookie) {
        throw new BiliError('关注动态需要在本地配置 B 站 Cookie')
      }
      const data = await this._get('/x/polymer/web-dynamic/v1/feed/all', { type: 'video' }, { signal })
      items = []
      for (const it of Array.isArray(data.items) ? data.items : []) {
        if (!it || typeof it !== 'object') continue
        const modules = it.modules && typeof it.modules === 'object' ? it.modules : {}
        const archive = modules?.module_dynamic?.major?.archive
        if (archive && typeof archive === 'object') {
          items.push({
            ...archive,
            author: modules?.module_author?.name || '',
          })
        }
      }
    } else {
      throw new Error('feed mode must be recommend, popular or dynamic')
    }

    const byBv = new Map()
    for (const item of items) {
      const v = buildVideo(item)
      if (v && !byBv.has(v.bvid)) byBv.set(v.bvid, v)
    }
    return [...byBv.values()].slice(0, cap)
  }

  async search(keyword, limit = 12, { signal } = {}) {
    const kw = String(keyword ?? '').trim().slice(0, 80)
    if (!kw) return []
    const cap = Math.max(1, Math.min(30, Math.trunc(Number(limit) || 12)))
    const data = await this._get(
      '/x/web-interface/wbi/search/type',
      {
        search_type: 'video',
        keyword: kw,
        page: 1,
        page_size: cap,
        order: 'totalrank',
      },
      { signed: true, signal },
    )
    const byBv = new Map()
    for (const item of Array.isArray(data.result) ? data.result : []) {
      const v = buildVideo(item)
      if (v && !byBv.has(v.bvid)) byBv.set(v.bvid, v)
    }
    return [...byBv.values()].slice(0, cap)
  }

  async detail(bvid, { signal } = {}) {
    if (!BV_RE.test(String(bvid ?? ''))) {
      throw new BiliError('视频 BV 号格式不正确')
    }
    const cached = this._details.get(bvid)
    if (cached && Date.now() < cached.expiresAt) {
      return cached.video
    }
    const data = await this._get('/x/web-interface/wbi/view', { bvid }, { signed: true, signal })
    const video = buildVideo(data)
    if (!video || video.bvid !== bvid) {
      throw new BiliError('B 站视频详情无效')
    }
    this._details.set(bvid, { expiresAt: Date.now() + 3600 * 1000, video })
    if (this._details.size > 128) {
      const oldest = this._details.keys().next().value
      this._details.delete(oldest)
    }
    return video
  }

  async detailByAid(aid, { signal } = {}) {
    if (typeof aid !== 'string' || !/^[1-9]\d{0,19}$/.test(aid)) {
      throw new BiliError('视频 AV 号格式不正确')
    }
    const data = await this._get('/x/web-interface/wbi/view', { aid }, { signed: true, signal })
    const video = buildVideo(data)
    if (!video) throw new BiliError('B 站视频详情无效')
    return video
  }

  async enrich(videoInput, { signal } = {}) {
    const video = await this.detail(videoInput.bvid, { signal })
    const result = {
      ...video,
      subtitles: '',
      comments: [],
      evidence_level: 'metadata_only',
      notes: [],
    }

    if (video.cid) {
      try {
        const player = await this._get(
          '/x/player/wbi/v2',
          { bvid: video.bvid, cid: video.cid },
          { signed: true, signal },
        )
        const rawTracks = player?.subtitle?.subtitles
        const tracks = Array.isArray(rawTracks)
          ? rawTracks.filter(t => t && typeof t === 'object')
          : []
        tracks.sort((a, b) => {
          const aZh = ['zh-CN', 'ai-zh'].includes(String(a.lan || '')) ? 0 : 1
          const bZh = ['zh-CN', 'ai-zh'].includes(String(b.lan || '')) ? 0 : 1
          return aZh - bZh
        })
        if (tracks.length) {
          let subUrl = String(tracks[0].subtitle_url || '')
          if (subUrl.startsWith('//')) subUrl = 'https:' + subUrl
          const subData = await this._json(subUrl, { api: false, signal })
          const lines = Array.isArray(subData.body) ? subData.body : []
          result.subtitles = lines
            .slice(0, 500)
            .filter(line => line && typeof line === 'object')
            .map(line => sanitizeBiliText(line.content, 500))
            .join('\n')
            .slice(0, 6000)
        }
        if (!result.subtitles) {
          result.notes.push('无可用字幕；未观看画面或音频，不能据此概括完整内容。')
        }
      } catch (err) {
        if (err instanceof RiskControlError || err instanceof AuthenticationError || signal?.aborted) {
          throw err
        }
        result.notes.push('字幕不可用：' + String(err?.message || err))
      }
    } else {
      result.notes.push('无字幕 CID；仅有视频元信息。')
    }

    if (video.aid) {
      try {
        const replies = await this._get(
          '/x/v2/reply',
          { type: 1, oid: video.aid, sort: 2, ps: 5, pn: 1 },
          { signal },
        )
        result.comments = (Array.isArray(replies.replies) ? replies.replies : [])
          .slice(0, 5)
          .filter(r => r && typeof r === 'object')
          .map(r => sanitizeBiliText(r?.content?.message, 300))
          .filter(Boolean)
      } catch (err) {
        if (err instanceof RiskControlError || err instanceof AuthenticationError || signal?.aborted) {
          throw err
        }
        result.notes.push('评论不可用：' + String(err?.message || err))
      }
    }

    if (result.subtitles) {
      result.evidence_level = 'subtitles'
      result.notes.push('字幕仅作文字证据（最多 6000 字，可能截断）；未观看画面或音频。')
    } else if (result.comments.length) {
      result.evidence_level = 'metadata_and_comments'
      result.notes.push('评论是观众观点，不等于视频事实。')
    }
    return result
  }
}
