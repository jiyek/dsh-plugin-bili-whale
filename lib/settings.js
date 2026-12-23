/**
 * Validated settings shared by the DSH host plugin, media analyzer, Bilibili DM client,
 * AstrBot bridge client, and browsing engine.
 * 100% backward-compatible with existing settings.json files.
 */
import { planDay, validateTimezone } from './state.js'

export const SECRET_KEYS = Object.freeze([
  'cookie',
  'sessdata',
  'bili_jct',
  'buvid3',
  'stt_api_key',
  'astrbot_token',
])

export const SHARE_ROUTE_MODES = Object.freeze([
  'auto',
  'bili_only',
  'astrbot_only',
  'both_always',
])

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: false,

  // Bilibili DM owner (Bilibili DM channel + household persona)
  bili_dm_enabled: true,
  bili_dm_reply_enabled: true,
  bili_dm_poll_seconds: 60,
  bili_dm_daily_reply_limit: 30,
  owner_mid: '',
  owner_name: '用户',
  owner_profile: '',
  require_mutual_follow: false,
  push_public_diary: false,

  // AstrBot Bridge (AstrBot HTTP bridge channel + household persona)
  astrbot_enabled: false,
  astrbot_base_url: 'http://127.0.0.1:8179',
  bot_name: 'AstrBot 角色',
  bot_profile: '',

  // Share routing & per-channel quotas
  share_route_mode: 'auto',
  daily_share_limit: 3,
  min_score: 7,
  share_cooldown_minutes: 60,
  dedup_days: 7,

  astrbot_daily_share_limit: 4,
  astrbot_min_score: 7,
  astrbot_share_cooldown_minutes: 45,
  astrbot_dedup_days: 7,

  // Fish <-> AstrBot controlled multi-turn background chat thresholds
  astrbot_chat_enabled: true,
  astrbot_chat_min_score: 8,
  astrbot_max_turns_per_share: 3,
  astrbot_daily_chat_turns_limit: 12,
  astrbot_turn_delay_seconds: 3.0,
  astrbot_chat_timeout_seconds: 120,

  // Fish identity & DSH models
  whale_name: 'B站伴侣',
  companion_workspace_dir: '',
  provider: '',
  model: '',
  persona_prompt: '',

  // Bilibili login & media analysis
  cookie_env: 'BILI_WHALE_COOKIE',
  require_login: true,
  media_enabled: true,
  require_media_analysis: true,
  vision_provider: '',
  vision_model: '',
  stt_base_url: '',
  stt_model: 'small',
  stt_language: 'zh',
  stt_config_path: '',
  ffmpeg_path: 'ffmpeg',
  ffprobe_path: 'ffprobe',
  frame_interval_seconds: 20,
  max_frames: 60,
  vision_batch_size: 6,
  audio_chunk_seconds: 90,
  max_video_minutes: 20,
  max_media_mb: 300,
  media_timeout_seconds: 180,

  // Schedule, tastes & risk control
  timezone: 'Asia/Shanghai',
  windows: Object.freeze(['12:00-13:00', '20:00-23:00']),
  wakeups_per_day: 2,
  skip_probability: 0.3,
  feed_mode: 'popular',
  initial_likes: Object.freeze([]),
  dislikes: Object.freeze([]),
  candidate_limit: 8,
  deep_read_limit: 2,
  browse_cooldown_minutes: 10,
  risk_pause_minutes: 60,
  request_interval: 2.0,
})

function normalizeShortList(value, key, { allowEmpty = true } = {}) {
  let list = value
  if (typeof value === 'string') {
    list = value
      .split(/[,，、\r\n]+/)
      .map(s => s.trim())
      .filter(Boolean)
  }
  if (
    !Array.isArray(list)
    || list.length > 30
    || (!allowEmpty && list.length === 0)
    || list.some(x => typeof x !== 'string' || !x.trim() || x.trim().length > 80)
  ) {
    throw new Error(`${key} 必须是${allowEmpty ? '最多 30 项' : ' 1～30 项'}的非空短文本列表`)
  }
  return list.map(x => x.trim())
}

function validateAstrBotUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed) return ''
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('astrbot_base_url 必须是合法的 HTTP/HTTPS 地址，例如 http://127.0.0.1:8179')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('astrbot_base_url 仅支持 http:// 或 https://')
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error('astrbot_base_url 不能包含账号密码或锚点；鉴权请填写 astrbot_token')
  }
  return trimmed.replace(/\/+$/, '')
}

export class Settings {
  constructor(values, secrets = {}) {
    Object.assign(this, values)
    Object.defineProperty(this, '_secrets', {
      value: {
        cookie: String(secrets.cookie ?? ''),
        sessdata: String(secrets.sessdata ?? ''),
        bili_jct: String(secrets.bili_jct ?? ''),
        buvid3: String(secrets.buvid3 ?? ''),
        stt_api_key: String(secrets.stt_api_key ?? ''),
        astrbot_token: String(secrets.astrbot_token ?? ''),
      },
      enumerable: false,
      writable: false,
    })
  }

  static fromMapping(config = {}, secrets = {}, env = process.env) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('配置必须是对象')
    }
    const merged = {
      ...DEFAULT_SETTINGS,
      windows: [...DEFAULT_SETTINGS.windows],
      initial_likes: [...DEFAULT_SETTINGS.initial_likes],
      dislikes: [...DEFAULT_SETTINGS.dislikes],
    }
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (Object.prototype.hasOwnProperty.call(config, key) && config[key] !== undefined) {
        merged[key] = config[key]
      }
    }
    // Backward compatibility alias if caller passes owner_name
    if (typeof config.owner_name === 'string' && !Object.prototype.hasOwnProperty.call(config, 'owner_name')) {
      merged.owner_name = config.owner_name
    }

    const mergedSecrets = {
      cookie: '',
      sessdata: '',
      bili_jct: '',
      buvid3: '',
      stt_api_key: '',
      astrbot_token: '',
    }
    for (const key of SECRET_KEYS) {
      if (Object.prototype.hasOwnProperty.call(secrets, key) && secrets[key] !== undefined) {
        mergedSecrets[key] = secrets[key]
      } else if (Object.prototype.hasOwnProperty.call(config, key) && config[key] !== undefined) {
        mergedSecrets[key] = config[key]
      }
    }

    const intRanges = [
      ['bili_dm_poll_seconds', 30, 600],
      ['bili_dm_daily_reply_limit', 0, 100],
      ['wakeups_per_day', 1, 6],
      ['candidate_limit', 2, 20],
      ['deep_read_limit', 1, 3],
      ['daily_share_limit', 0, 10],
      ['min_score', 0, 10],
      ['share_cooldown_minutes', 1, 1440],
      ['dedup_days', 1, 90],
      ['astrbot_daily_share_limit', 0, 20],
      ['astrbot_min_score', 0, 10],
      ['astrbot_share_cooldown_minutes', 1, 1440],
      ['astrbot_dedup_days', 1, 90],
      ['astrbot_chat_min_score', 0, 10],
      ['astrbot_max_turns_per_share', 0, 10],
      ['astrbot_daily_chat_turns_limit', 0, 50],
      ['astrbot_chat_timeout_seconds', 10, 600],
      ['browse_cooldown_minutes', 1, 1440],
      ['risk_pause_minutes', 30, 1440],
      ['frame_interval_seconds', 5, 120],
      ['max_frames', 2, 240],
      ['vision_batch_size', 1, 12],
      ['audio_chunk_seconds', 10, 120],
      ['max_video_minutes', 1, 120],
      ['max_media_mb', 20, 2048],
      ['media_timeout_seconds', 10, 1800],
    ]
    for (const [key, low, high] of intRanges) {
      const value = merged[key]
      if (!Number.isInteger(value) || value < low || value > high) {
        throw new Error(`${key} 必须是 ${low}～${high} 的整数`)
      }
    }

    const floatRanges = [
      ['skip_probability', 0, 1],
      ['request_interval', 1, 30],
      ['astrbot_turn_delay_seconds', 1, 60],
    ]
    for (const [key, low, high] of floatRanges) {
      const value = merged[key]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high) {
        throw new Error(`${key} 必须介于 ${low}～${high}`)
      }
    }

    for (const key of [
      'enabled',
      'bili_dm_enabled',
      'bili_dm_reply_enabled',
      'require_mutual_follow',
      'push_public_diary',
      'astrbot_enabled',
      'astrbot_chat_enabled',
      'require_login',
      'media_enabled',
      'require_media_analysis',
    ]) {
      if (typeof merged[key] !== 'boolean') {
        throw new Error(`${key} 必须是布尔值`)
      }
    }

    for (const key of [
      'owner_mid',
      'owner_name',
      'owner_profile',
      'astrbot_base_url',
      'bot_name',
      'bot_profile',
      'share_route_mode',
      'whale_name',
      'companion_workspace_dir',
      'provider',
      'model',
      'persona_prompt',
      'cookie_env',
      'vision_provider',
      'vision_model',
      'stt_base_url',
      'stt_model',
      'stt_language',
      'stt_config_path',
      'ffmpeg_path',
      'ffprobe_path',
      'timezone',
    ]) {
      if (typeof merged[key] !== 'string') {
        throw new Error(`${key} 必须是字符串`)
      }
    }
    for (const key of SECRET_KEYS) {
      if (typeof mergedSecrets[key] !== 'string') {
        throw new Error(`${key} 必须是字符串`)
      }
    }

    merged.owner_mid = merged.owner_mid.trim()
    merged.owner_name = merged.owner_name.trim().slice(0, 60) || '用户'
    merged.bot_name = merged.bot_name.trim().slice(0, 60) || 'AstrBot 角色'
    merged.whale_name = merged.whale_name.trim().slice(0, 60) || 'B站伴侣'
    merged.companion_workspace_dir = merged.companion_workspace_dir.trim()
    merged.owner_profile = merged.owner_profile.trim().slice(0, 1000)
    merged.bot_profile = merged.bot_profile.trim().slice(0, 1000)

    if (merged.owner_mid && !/^[1-9]\d{0,19}$/.test(merged.owner_mid)) {
      throw new Error('owner_mid 必须填写有效的 B 站数字 UID')
    }
    if (/[\u0000-\u001f\u007f]/u.test(merged.companion_workspace_dir)) {
      throw new Error('companion_workspace_dir 必须是单行目录路径')
    }
    if (!SHARE_ROUTE_MODES.includes(merged.share_route_mode)) {
      throw new Error(`share_route_mode 只能是 ${SHARE_ROUTE_MODES.join('、')}`)
    }
    merged.astrbot_base_url = validateAstrBotUrl(merged.astrbot_base_url)
    if (merged.astrbot_enabled && !merged.astrbot_base_url) {
      throw new Error('开启 AstrBot AstrBot 角色通道时必须填写 astrbot_base_url')
    }

    const astrToken = mergedSecrets.astrbot_token.trim()
    if (
      astrToken
      && (astrToken.length > 2048 || [...astrToken].some(c => c.charCodeAt(0) < 33 || c.charCodeAt(0) > 126))
    ) {
      throw new Error('astrbot_token 格式无效，请填写不含空格与换行的单行密钥')
    }

    if (merged.persona_prompt.length > 20000) {
      throw new Error('persona_prompt 不能超过 20000 字')
    }
    if (!merged.ffmpeg_path.trim() || !merged.ffprobe_path.trim()) {
      throw new Error('ffmpeg_path 和 ffprobe_path 不能为空')
    }
    if (!['popular', 'recommend', 'dynamic'].includes(merged.feed_mode)) {
      throw new Error('feed_mode 只能是 popular、recommend 或 dynamic')
    }

    merged.windows = normalizeShortList(merged.windows, 'windows', { allowEmpty: false })
    merged.initial_likes = normalizeShortList(merged.initial_likes, 'initial_likes', { allowEmpty: true })
    merged.dislikes = normalizeShortList(merged.dislikes, 'dislikes', { allowEmpty: true })

    validateTimezone(merged.timezone)
    planDay(
      '2026-01-01',
      merged.windows,
      merged.timezone,
      merged.wakeups_per_day,
      merged.skip_probability,
      () => 0.99,
    )

    const instance = new Settings(merged, mergedSecrets)
    instance.bilibiliCredentials(env)
    return instance
  }

  bilibiliCredentials(env = process.env) {
    const { cookie, sessdata, bili_jct: biliJct, buvid3 } = this._secrets
    const directFields = Boolean(sessdata.trim() || biliJct.trim() || buvid3.trim())
    const envRaw = !directFields && this.cookie_env ? String(env?.[this.cookie_env] ?? '').trim() : ''
    const raw = cookie.trim() || envRaw
    if (raw.length > 32768 || [...raw].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) > 126)) {
      throw new Error('Cookie 格式无效，请填写单行 HTTP Cookie')
    }
    const values = new Map()
    for (const item of raw.split(';')) {
      const trimmed = item.trim()
      if (!trimmed) continue
      const eq = trimmed.indexOf('=')
      if (eq <= 0) throw new Error('Cookie 格式无效，请填写 name=value 格式')
      const name = trimmed.slice(0, eq).trim()
      const val = trimmed.slice(eq + 1).trim()
      if (!/^[A-Za-z0-9_-]+$/.test(name)) {
        throw new Error('Cookie 格式无效，请填写合法字段名')
      }
      values.set(name, val)
    }

    for (const [name, rawVal] of [
      ['SESSDATA', sessdata],
      ['bili_jct', biliJct],
      ['buvid3', buvid3],
    ]) {
      const val = rawVal.trim()
      if (!val) continue
      const cleaned = val.replace(new RegExp(`^${name}\\s*=\\s*`, 'i'), '').replace(/^["']+|["']+$/g, '')
      if (
        !cleaned
        || cleaned.length > 8192
        || [...cleaned].some(c => c.charCodeAt(0) < 33 || c.charCodeAt(0) > 126 || c === ';')
      ) {
        throw new Error(`B 站凭据字段 ${name} 格式无效，请仅填写对应值`)
      }
      values.set(name, cleaned)
    }

    const cookieHeader = [...values.entries()]
      .map(([name, val]) => `${name}=${val.replace(/,/g, '%2C')}`)
      .join('; ')

    return {
      cookieHeader,
      sessdata: values.get('SESSDATA') || '',
      biliJct: values.get('bili_jct') || '',
      buvid3: values.get('buvid3') || '',
    }
  }

  bilibiliCookie(env = process.env) {
    return this.bilibiliCredentials(env).cookieHeader
  }

  sttApiKey(env = process.env) {
    return (
      this._secrets.stt_api_key.trim()
      || String(env?.BILI_WHALE_STT_KEY ?? '').trim()
      || String(env?.OPENAI_API_KEY ?? '').trim()
    )
  }

  astrbotToken(env = process.env) {
    return (
      this._secrets.astrbot_token.trim()
      || String(env?.BILI_WHALE_ASTRBOT_TOKEN ?? '').trim()
    )
  }

  credentialSummary(env = process.env) {
    const cred = this.bilibiliCredentials(env)
    return {
      configured: Boolean(cred.cookieHeader),
      hasSessdata: Boolean(cred.sessdata),
      hasBiliJct: Boolean(cred.biliJct),
      validBiliJctFormat: /^[0-9a-fA-F]{32}$/.test(cred.biliJct),
      hasBuvid3: Boolean(cred.buvid3),
      hasSttApiKey: Boolean(this._secrets.stt_api_key.trim()),
      hasAstrbotToken: Boolean(this.astrbotToken(env)),
    }
  }

  toPublicObject() {
    const out = {}
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      const v = this[key]
      out[key] = Array.isArray(v) ? [...v] : v
    }
    return out
  }
}
