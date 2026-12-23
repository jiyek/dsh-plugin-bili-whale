/**
 * Local AstrBot HTTP bridge client for background video sharing,
 * bounded multi-turn bridge dialogue, and session settlement.
 * Never logs or echoes Bearer tokens; sanitizes all external reply strings.
 */
import crypto from 'node:crypto'

const BV_RE = /^BV[0-9A-Za-z]{10}$/

export class AstrBotError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AstrBotError'
  }
}

export class AstrBotAuthError extends AstrBotError {
  constructor(message) {
    super(message)
    this.name = 'AstrBotAuthError'
  }
}

export class AstrBotDeliveryError extends AstrBotError {
  constructor(message, { uncertain = false, code = null } = {}) {
    super(message)
    this.name = 'AstrBotDeliveryError'
    this.uncertain = Boolean(uncertain)
    this.code = code
  }
}

export function sanitizeExternalText(value, limit = 1000) {
  if (typeof value !== 'string') return ''
  const noCq = value.replace(/\[CQ:[^\]]*\]/g, '')
  let out = ''
  for (const ch of noCq) {
    const cp = ch.codePointAt(0)
    if (ch === '\n' || ch === '\t' || cp >= 32) out += ch
  }
  return [...out.trim()].slice(0, limit).join('')
}

export function sanitizeInterestHints(rawList) {
  if (!Array.isArray(rawList)) return []
  const out = []
  const seen = new Set()
  for (const item of rawList.slice(0, 6)) {
    const clean = sanitizeExternalText(item, 30).replace(/https?:\/\/\S+/g, '').trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= 3) break
  }
  return out
}

function isPreDispatchConnectionRefused(err) {
  if (err?.cause?.syscall === 'connect' || err?.syscall === 'connect') {
    return true
  }
  const code = err?.cause?.code || err?.code || ''
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'EACCES'
}

async function readBoundedJson(response, maxBytes = 256 * 1024) {
  if (!response.body) return null
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw new Error('Response too large')
      chunks.push(Buffer.from(value))
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) return {}
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JSON object')
  }
  return parsed
}

export class AstrBotBridgeClient {
  constructor({
    baseUrl = 'http://127.0.0.1:8179',
    token = '',
    fetch: customFetch = null,
    requestTimeoutMs = 45000,
    sanitizePayload = value => value,
  } = {}) {
    this._baseUrl = String(baseUrl || '').trim().replace(/\/+$/, '')
    this._token = String(token || '').trim()
    this._fetch = customFetch || globalThis.fetch
    this._timeoutMs = Math.max(3000, Number(requestTimeoutMs) || 45000)
    this._sanitizePayload = sanitizePayload
  }

  updateConnection({ baseUrl, token } = {}) {
    if (baseUrl !== undefined) {
      this._baseUrl = String(baseUrl || '').trim().replace(/\/+$/, '')
    }
    if (token !== undefined) {
      this._token = String(token || '').trim()
    }
  }

  _requireReady() {
    if (!this._baseUrl) {
      throw new AstrBotDeliveryError('未配置 AstrBot 桥接地址（astrbot_base_url）', {
        uncertain: false,
        code: 'MISSING_URL',
      })
    }
    let parsed
    try {
      parsed = new URL(this._baseUrl)
    } catch {
      throw new AstrBotDeliveryError('AstrBot 桥接地址格式无效', {
        uncertain: false,
        code: 'INVALID_URL',
      })
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      throw new AstrBotDeliveryError('AstrBot 桥接地址不安全或协议不支持', {
        uncertain: false,
        code: 'INVALID_URL',
      })
    }
    if (!this._token) {
      throw new AstrBotDeliveryError(
        '未配置 AstrBot 桥接鉴权 Token（请在 DSH「设置 → B站养鱼」填写 astrbot_token）',
        { uncertain: false, code: 'MISSING_TOKEN' },
      )
    }
  }

  async _request(method, subpath, body = null, { timeoutMs = this._timeoutMs, signal } = {}) {
    this._requireReady()
    const url = `${this._baseUrl}${subpath}`
    const headers = {
      Authorization: `Bearer ${this._token}`,
      Accept: 'application/json',
    }
    if (body !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8'
    }

    let response
    try {
      response = await this._fetch(url, {
        method,
        headers,
        body: body === null ? undefined : JSON.stringify(this._sanitizePayload(body)),
        redirect: 'error',
        signal: signal
          ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
          : AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      if (signal?.aborted) throw err
      if (isPreDispatchConnectionRefused(err)) {
        throw new AstrBotDeliveryError(
          '无法连接本机 AstrBot 桥接服务（请确认 AstrBot 已启动且启用了 astrbot_plugin_whale_bridge）',
          { uncertain: false, code: 'OFFLINE' },
        )
      }
      throw new AstrBotDeliveryError('AstrBot 桥接请求超时或连接中断', {
        uncertain: true,
        code: 'TIMEOUT_OR_NETWORK',
      })
    }

    let payload = null
    try {
      payload = this._sanitizePayload(await readBoundedJson(response))
    } catch {
      if (response.status === 401 || response.status === 403) {
        throw new AstrBotAuthError('AstrBot 桥接 Token 鉴权失败，请核对两端配置的 Token 是否一致')
      }
      throw new AstrBotDeliveryError(`AstrBot 桥接返回无效响应（HTTP ${response.status}）`, {
        uncertain: response.status >= 500 || response.status === 200,
        code: `HTTP_${response.status}`,
      })
    }

    if (response.status === 401 || response.status === 403) {
      throw new AstrBotAuthError('AstrBot 桥接 Token 鉴权失败，请核对两端配置的 Token 是否一致')
    }
    if (!response.ok || payload?.ok === false) {
      const safeMsg = sanitizeExternalText(payload?.error || payload?.message, 200)
        || `AstrBot 桥接拒绝请求（HTTP ${response.status}）`
      const definitive = (
        (response.status >= 400 && response.status < 500)
        || payload?.committed === false
      )
      throw new AstrBotDeliveryError(safeMsg, {
        uncertain: !definitive,
        code: sanitizeExternalText(payload?.code, 60) || `HTTP_${response.status}`,
      })
    }
    return payload
  }

  async health({ signal } = {}) {
    const data = await this._request('GET', '/health', null, { timeoutMs: 8000, signal })
    return {
      ok: Boolean(data.ok),
      ready: Boolean(data.ready),
      persona_id: sanitizeExternalText(data.persona_id, 80),
      owner_bound: Boolean(data.owner_bound),
      livingmemory_ready: Boolean(data.livingmemory_ready),
      forward_enabled: Boolean(data.forward_enabled),
      forwards_today: Number(data.forwards_today || 0),
      forward_daily_limit: Number(data.forward_daily_limit || 0),
    }
  }

  async test({ whaleName = 'B站伴侣', botName = 'AstrBot', greeting = '', askReply = true, signal } = {}) {
    const data = await this._request(
      'POST',
      '/whale/test',
      {
        whale_name: sanitizeExternalText(whaleName, 60) || 'B站伴侣',
        bot_name: sanitizeExternalText(botName, 60) || 'AstrBot',
        greeting: sanitizeExternalText(greeting, 240),
        ask_reply: Boolean(askReply),
      },
      { timeoutMs: 30000, signal },
    )
    return {
      ok: true,
      persona_id: sanitizeExternalText(data.persona_id, 80),
      livingmemory_ready: Boolean(data.livingmemory_ready),
      owner_bound: Boolean(data.owner_bound),
      greeting: sanitizeExternalText(data.greeting, 240),
      reply: sanitizeExternalText(data.reply, 400),
    }
  }

  async shareVideo(
    {
      sessionId = crypto.randomUUID(),
      whaleName = 'B站伴侣',
      botName = 'AstrBot',
      ownerName = '用户',
      video,
      score = 0,
      reasonForBot = '',
      videoSummary = '',
      allowFollowup = true,
      maxTurns = 3,
      alreadySharedToOwner = false,
    },
    { timeoutMs = this._timeoutMs, signal } = {},
  ) {
    const bvid = String(video?.bvid || '').trim()
    if (!BV_RE.test(bvid)) {
      throw new AstrBotDeliveryError('分享视频缺少有效 BV 号', { uncertain: false, code: 'INVALID_BVID' })
    }
    const reason = sanitizeExternalText(reasonForBot, 600)
    if (!reason) {
      throw new AstrBotDeliveryError('发送给 AstrBot 桥接的推荐语不能为空', { uncertain: false, code: 'EMPTY_REASON' })
    }

    const data = await this._request(
      'POST',
      '/whale/share',
      {
        session_id: String(sessionId),
        whale_name: sanitizeExternalText(whaleName, 60) || 'B站伴侣',
        bot_name: sanitizeExternalText(botName, 60) || 'AstrBot',
        owner_name: sanitizeExternalText(ownerName, 60) || '用户',
        video: {
          bvid,
          title: sanitizeExternalText(video?.title, 200),
          author: sanitizeExternalText(video?.author, 100),
          url: `https://www.bilibili.com/video/${bvid}`,
          evidence_level: sanitizeExternalText(video?.evidence_level, 80),
          coverage_note: sanitizeExternalText(video?.coverage_note, 200),
        },
        score: Number.isInteger(score) ? score : 0,
        reason_for_bot: reason,
        video_summary: sanitizeExternalText(videoSummary, 1200),
        allow_followup: Boolean(allowFollowup),
        max_turns: Math.max(0, Math.min(10, Math.trunc(Number(maxTurns) || 0))),
        already_shared_to_owner: Boolean(alreadySharedToOwner),
      },
      { timeoutMs, signal },
    )

    const receipt = sanitizeExternalText(String(data.receipt ?? data.session_id ?? ''), 120)
    if (!receipt) {
      throw new AstrBotDeliveryError('AstrBot 桥接未返回有效会话回执，保留去重占位', {
        uncertain: true,
        code: 'MISSING_RECEIPT',
      })
    }

    return {
      ok: true,
      sessionId: sanitizeExternalText(data.session_id || sessionId, 120),
      receipt,
      reply: sanitizeExternalText(data.reply, 800),
      shouldContinue: Boolean(data.should_continue),
      interestHints: sanitizeInterestHints(data.interest_hints),
    }
  }

  async replyTurn(
    { sessionId, turn, message, whaleWantsContinue = true },
    { timeoutMs = this._timeoutMs, signal } = {},
  ) {
    const sid = sanitizeExternalText(sessionId, 120)
    const msg = sanitizeExternalText(message, 600)
    if (!sid || !msg) {
      throw new AstrBotDeliveryError('追聊会话或消息为空', { uncertain: false, code: 'INVALID_TURN' })
    }
    const data = await this._request(
      'POST',
      '/whale/reply',
      {
        session_id: sid,
        turn: Math.trunc(Number(turn) || 1),
        message: msg,
        whale_wants_continue: Boolean(whaleWantsContinue),
      },
      { timeoutMs, signal },
    )
    return {
      ok: true,
      sessionId: sid,
      turn: Number(data.turn ?? turn),
      reply: sanitizeExternalText(data.reply, 800),
      shouldContinue: Boolean(data.should_continue),
      interestHints: sanitizeInterestHints(data.interest_hints),
    }
  }

  async finishSession(
    { sessionId, reason = 'completed', alreadySharedToOwner = false },
    { timeoutMs = this._timeoutMs, signal } = {},
  ) {
    const sid = sanitizeExternalText(sessionId, 120)
    if (!sid) {
      throw new AstrBotDeliveryError('收尾缺少有效 session_id', { uncertain: false, code: 'INVALID_SESSION' })
    }
    const data = await this._request(
      'POST',
      '/whale/finish',
      {
        session_id: sid,
        reason: sanitizeExternalText(reason, 80) || 'completed',
        already_shared_to_owner: Boolean(alreadySharedToOwner),
      },
      { timeoutMs, signal },
    )
    return {
      ok: true,
      sessionId: sid,
      memorySaved: Boolean(data.memory_saved),
      memoryBackend: sanitizeExternalText(data.memory_backend, 60),
      forwardedToQq: Boolean(data.forwarded_to_qq),
      forwardNote: sanitizeExternalText(data.forward_note, 200),
    }
  }
}
