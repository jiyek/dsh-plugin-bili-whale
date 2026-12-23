import { formatDuration } from './bilibili.js'

const LABELS = Object.freeze({ browse: '刷视频', rest: '休息日', astrbot_chat: '桥接互动' })
const EVIDENCE_LABELS = Object.freeze({
  frames_and_audio: '已完成音画分析',
  frames_no_audio_track: '已抽样分析画面，视频无音轨',
  metadata_only: '仅查看视频信息',
  metadata_and_comments: '已查看视频信息和评论',
  subtitles: '已读取字幕，未分析音画',
  astrbot_interaction: '已通过桥接交流',
})
const SAFE_ERROR_TYPES = new Set([
  'AbortError', 'AstrBotAuthError', 'AstrBotDeliveryError', 'AuthenticationError',
  'BiliError', 'DmDeliveryError', 'Error', 'MediaError', 'MediaUnavailable',
  'RangeError', 'RiskControlError', 'StateError', 'SyntaxError', 'TimeoutError', 'TypeError',
])
const BVID = /^BV[0-9A-Za-z]{10}$/
const CONTROL = /[\p{Cc}\p{Cf}\p{Cs}]/gu
const CQ_CODE = /\[\s*cq\s*[:：][^\]]*(?:\]|$)/giu
const URL = /(?:(?:[a-z][a-z0-9+.-]*[:：])?\/\/|www\.|(?:[a-z0-9-]+\.)+[a-z]{2,}\/)[^\s<>「」，。；！？]*/giu
const AUTH_HEADER = /(?<![a-z0-9_])(?:set-cookie|cookies?|authorization)[ \t]*[:：][^\n]*/giu
const CREDENTIAL_FIELD = new RegExp(
  String.raw`(?<![a-z0-9_])(?:sessdata|bili_jct|buvid3|dedeuserid(?:__ckmd5)?|cookies?|`
  + String.raw`authorization|password|api[ _-]?key|access_key|sessionid|ticket|signature|`
  + String.raw`(?:(?:access|refresh|csrf|auth|astrbot)[ _-]?)?token|client[ _-]?secret|密码|密钥|令牌)`
  + String.raw`['"]?[ \t]*[:=：][ \t]*(?:"[^"\n]*"|'[^'\n]*'|[^;\s，。；<>"']+)`,
  'giu',
)
const TOKEN = /(?<![a-z0-9_])(?:bearer[ \t]+[^\s，。；,<>]+|sk-[a-z0-9_-]{12,}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)/giu
const PRIVATE_KEY = /-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/giu
const MARKDOWN_SPECIAL = /[\\\x60*_[\]<>#!~|]/g

export function diaryKind(entry) {
  if (typeof entry?.kind === 'string' && Object.hasOwn(LABELS, entry.kind)) return entry.kind
  // Older records used the public/private fields without an explicit kind.
  if (entry?.kind == null && (typeof entry?.public === 'string' || typeof entry?.private === 'string')) return 'browse'
  return ''
}

export function safeErrorType(name) {
  return SAFE_ERROR_TYPES.has(name) ? name : 'Error'
}

export function formatDiaryTime(value, timezone = 'Asia/Shanghai') {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  if (typeof value === 'string') {
    // Interpret date-only and offset-free legacy timestamps in the configured zone.
    const local = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d)(?::\d\d(?:\.\d+)?)?)?$/.exec(value)
    if (local) {
      const time = local[2] || '00:00'
      const stamp = new Date(local[1] + 'T' + time + ':00Z')
      return Number.isFinite(stamp.getTime()) && stamp.toISOString().slice(0, 16) === local[1] + 'T' + time
        ? local[1] + ' ' + time
        : ''
    }
    if (!/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/i.test(value)) return ''
  }
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date)
}

export function cleanDiaryText(value, { redact = text => text, limit, singleLine = false } = {}) {
  if (typeof value !== 'string') return ''
  let text = redact(value)
    .replace(/\\+r\\+n|\\+[rn]/g, '\n')
    .replace(/\r\n?|\u2028|\u2029/g, '\n')
    .replace(CONTROL, ch => ch === '\n' || ch === '\t' ? ch : '')
    .replace(/[^，。！？、；：（）《》“”‘’「」]+/gu, part => part.normalize('NFKC'))
  text = redact(text)
    .replace(CQ_CODE, ' ')
    .replace(AUTH_HEADER, ' ')
    .replace(CREDENTIAL_FIELD, ' ')
    .replace(TOKEN, ' ')
    .replace(PRIVATE_KEY, ' ')
    .replace(URL, ' ')
    .replace(/<[^>]*>/gu, ' ')
    .split('\n').map(line => line.replace(/\s+/gu, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (singleLine) text = text.replace(/\s+/gu, ' ')
  return limit === undefined ? text : [...text].slice(0, limit).join('').trimEnd()
}

export function renderDiary(entry, {
  includePrivate = false, markdown = false, timezone, redact, stamp = formatDiaryTime(entry?.at, timezone),
} = {}) {
  const kind = diaryKind(entry)
  if (!kind) return ''
  const rawBody = includePrivate ? entry.private || entry.private_diary || entry.self_diary : entry.public
  const body = cleanDiaryText(rawBody, { redact })
  const lines = []
  for (const reading of Array.isArray(entry.readings) ? entry.readings.slice(0, 3) : []) {
    if (typeof reading?.bvid !== 'string' || !BVID.test(reading.bvid)) continue
    const { bvid, coverage, evidence_level: level } = reading
    const title = cleanDiaryText(reading.title, { redact, limit: 150, singleLine: true }) || '标题未记录'
    const author = cleanDiaryText(reading.author, { redact, limit: 80, singleLine: true })
    const total = formatDuration(reading.duration_seconds)
    const duration = total || formatDuration(coverage?.duration_seconds)
    const firstPart = Number.isInteger(coverage?.part_count) && coverage.part_count > 1
    let status = typeof level === 'string' && Object.hasOwn(EVIDENCE_LABELS, level)
      ? EVIDENCE_LABELS[level]
      : '分析状态未记录'
    if (level === 'frames_and_audio' || level === 'frames_no_audio_track') {
      const partial = firstPart || coverage?.full_timeline === false
      const incomplete = coverage?.audio_complete === false || reading.analysis_truncated === true
      if (firstPart) status = '已分析首个分 P'
      else if (partial) status = '已分析部分时间轴'
      if (incomplete) status = partial ? status + '，材料不完整' : '分析材料不完整'
    }
    if (reading.media_analysis_failed === true) status = '音画分析未完成，' + status
    const escape = text => markdown ? text.replace(MARKDOWN_SPECIAL, '\\$&') : text
    const label = '《' + escape(title) + '》'
    const meta = [escape(author), duration && (firstPart && !total ? '首 P 约 ' : '约 ') + duration]
      .filter(Boolean).join(' · ')
    const detail = label + (meta ? ' — ' + meta : '')
    const url = 'https://www.bilibili.com/video/' + bvid
    lines.push(markdown
      ? '> - ' + detail + ' · [' + bvid + '](' + url + ')（' + status + '）'
      : '- ' + detail + '（' + status + '）\n  ' + url)
  }
  if (!lines.length && !body) return ''
  const sections = [(markdown ? '## ' : '') + (stamp || '时间未记录') + ' · ' + LABELS[kind]]
  if (lines.length) sections.push([markdown ? '> **观看清单**' : '观看清单', ...lines].join('\n'))
  if (body) sections.push(markdown ? body.replace(MARKDOWN_SPECIAL, '\\$&') : body)
  if (markdown) sections.push('---')
  return sections.join('\n\n')
}
