/**
 * Zero-dependency Bilibili QR login + PNG Data URL encoder for DSH Settings UI.
 * Credentials are never echoed back to the browser.
 */
import { randomUUID } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import qrcode from '../vendor/qrcode/qrcode.mjs'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
const PASSPORT = 'https://passport.bilibili.com'
const INTERVAL_MS = 2000
const TTL_MS = 180000
const TERMINAL = new Set(['success', 'expired', 'cancelled', 'error'])

export class QrAuthError extends Error {
  constructor(message) {
    super(message)
    this.name = 'QrAuthError'
  }
}

let CRC_TABLE = null
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = (c & 1) === 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
      CRC_TABLE[n] = c >>> 0
    }
  }
  let crc = 0xFFFFFFFF
  for (const b of buf) crc = CRC_TABLE[(crc ^ b) & 0xFF] ^ (crc >>> 8)
  return (crc ^ 0xFFFFFFFF) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, sum])
}

export function qrDataUrl(text, { width = 220, margin = 2, ec = 'M' } = {}) {
  const q = qrcode(0, ec)
  q.addData(String(text), 'Byte')
  q.make()
  const modules = q.getModuleCount()
  const inner = modules + margin * 2
  const scale = Math.max(1, Math.floor(width / inner) || 6)
  const drawn = inner * scale
  const size = width > drawn ? width : drawn
  const offset = Math.floor((size - drawn) / 2)
  const raw = Buffer.alloc((size + 1) * size, 0xFF)
  for (let y = 0; y < size; y += 1) raw[y * (size + 1)] = 0
  for (let mr = 0; mr < modules; mr += 1) {
    for (let mc = 0; mc < modules; mc += 1) {
      if (!q.isDark(mr, mc)) continue
      const y0 = offset + (margin + mr) * scale
      const x0 = offset + (margin + mc) * scale
      for (let dy = 0; dy < scale; dy += 1) {
        const row = (y0 + dy) * (size + 1) + 1
        raw.fill(0x00, row + x0, row + x0 + scale)
      }
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 0
  const png = Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  return 'data:image/png;base64,' + png.toString('base64')
}

async function passportRequest(fetcher, url, { signal } = {}) {
  try {
    const response = await fetcher(url, {
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]),
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        referer: PASSPORT + '/login',
      },
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    const reader = response.body.getReader()
    const chunks = []
    let size = 0
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        size += value.length
        if (size > 128 * 1024) throw new Error('body too large')
        chunks.push(Buffer.from(value))
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (body.code !== 0) throw new Error('code=' + body.code)
    return { data: body.data, response }
  } catch {
    throw new QrAuthError(signal?.aborted ? '扫码登录已取消。' : 'B 站扫码请求失败，请稍后重试。')
  }
}

export class QrAuth {
  constructor({ save, fetch = globalThis.fetch, now = Date.now }) {
    this.save = save
    this.fetch = fetch
    this.now = now
    this.current = null
    this.nextStart = 0
    this.disposed = false
  }

  state(session) {
    return {
      id: session.id,
      status: session.status,
      expiresAt: session.expiresAt,
      ...(session.status === 'waiting' || session.status === 'scanned' ? { image: session.image } : {}),
      ...(session.account ? { account: session.account } : {}),
      ...(session.error ? { error: session.error } : {}),
    }
  }

  check(session) {
    if (this.disposed || this.current !== session || session.controller.signal.aborted) {
      throw new QrAuthError('扫码流程已失效，请重新生成二维码。')
    }
    if (this.now() >= session.expiresAt) {
      session.status = 'expired'
      throw new QrAuthError('二维码已过期，请重新生成。')
    }
  }

  async start() {
    if (this.disposed) throw new QrAuthError('登录服务已关闭。')
    if (this.now() < this.nextStart) throw new QrAuthError('请稍等两秒后再生成二维码。')
    this.nextStart = this.now() + INTERVAL_MS
    this.cancel()
    const session = {
      id: randomUUID(),
      status: 'waiting',
      controller: new AbortController(),
      expiresAt: this.now() + TTL_MS,
      nextPoll: this.now() + INTERVAL_MS,
    }
    this.current = session
    try {
      const { data } = await passportRequest(
        this.fetch,
        PASSPORT + '/x/passport-login/web/qrcode/generate',
        { signal: session.controller.signal },
      )
      this.check(session)
      let url
      try {
        url = new URL(data?.url)
      } catch {
        throw new QrAuthError('二维码响应无效，请稍后重试。')
      }
      if (
        ![PASSPORT, 'https://account.bilibili.com'].includes(url.origin)
        || url.username
        || url.password
        || typeof data?.qrcode_key !== 'string'
        || !/^[A-Za-z0-9_-]{1,256}$/.test(data.qrcode_key)
      ) {
        throw new QrAuthError('二维码响应无效，请稍后重试。')
      }
      session.key = data.qrcode_key
      session.image = qrDataUrl(url.href, { width: 220, margin: 2 })
      this.check(session)
      return this.state(session)
    } catch (error) {
      session.status = session.controller.signal.aborted ? 'cancelled' : 'error'
      delete session.key
      delete session.image
      throw error instanceof QrAuthError ? error : new QrAuthError('二维码生成失败，请重试。')
    }
  }

  async poll(id) {
    const session = this.current
    if (!session || session.id !== id) throw new QrAuthError('扫码流程已失效，请重新生成二维码。')
    if (TERMINAL.has(session.status)) return this.state(session)
    if (this.now() >= session.expiresAt) {
      session.status = 'expired'
      session.controller.abort()
      delete session.key
      delete session.image
      return this.state(session)
    }
    if (session.flight) return session.flight
    if (this.now() < session.nextPoll) return this.state(session)
    session.nextPoll = this.now() + INTERVAL_MS
    session.flight = this._pollOnce(session).finally(() => {
      session.flight = null
    })
    return session.flight
  }

  async _pollOnce(session) {
    try {
      const url = new URL('/x/passport-login/web/qrcode/poll', PASSPORT)
      url.searchParams.set('qrcode_key', session.key)
      const { data, response } = await passportRequest(this.fetch, url, {
        signal: session.controller.signal,
      })
      this.check(session)
      if (data?.code === 86101) session.status = 'waiting'
      else if (data?.code === 86090) session.status = 'scanned'
      else if (data?.code === 86038) session.status = 'expired'
      else if (data?.code === 0) {
        const values = {}
        const setCookies = typeof response.headers.getSetCookie === 'function'
          ? response.headers.getSetCookie()
          : []
        for (const cookie of setCookies) {
          const pair = String(cookie).split(';', 1)[0]
          const split = pair.indexOf('=')
          if (split <= 0) continue
          const name = pair.slice(0, split).trim()
          if (['SESSDATA', 'bili_jct', 'buvid3'].includes(name)) {
            values[name] = pair.slice(split + 1).trim()
          }
        }
        if (!values.SESSDATA || !values.bili_jct) {
          throw new QrAuthError('扫码未返回完整登录 Cookie，请重试或手动粘贴凭据。')
        }
        session.account = await this.save({
          cookie: '',
          sessdata: values.SESSDATA,
          bili_jct: values.bili_jct,
          buvid3: values.buvid3 || '',
        })
        session.status = 'success'
      } else {
        throw new QrAuthError('无法识别扫码状态，请重新生成二维码。')
      }
    } catch (error) {
      if (!TERMINAL.has(session.status)) {
        session.status = session.controller.signal.aborted ? 'cancelled' : 'error'
        session.error = error instanceof QrAuthError ? error.message : String(error?.message || '登录未保存，请重新扫码。')
      }
    }
    if (TERMINAL.has(session.status)) {
      delete session.key
      delete session.image
    }
    return this.state(session)
  }

  cancel(id) {
    const session = this.current
    if (!session || (id && session.id !== id)) return { status: 'cancelled' }
    if (!TERMINAL.has(session.status)) session.status = 'cancelled'
    session.controller.abort()
    delete session.key
    delete session.image
    return this.state(session)
  }

  dispose() {
    this.disposed = true
    this.cancel()
  }
}
