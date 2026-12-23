/**
 * Persistent daily plans, dual diaries, channel-scoped share reservations,
 * and AstrBot interaction turn/history records.
 * Seamlessly migrates v1 state.json entries lacking `channel` (defaulting to 'bili_dm').
 */
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { diaryKind, formatDiaryTime, renderDiary, safeErrorType } from './diary.js'

export const SHARE_CHANNELS = Object.freeze(['bili_dm', 'astrbot_bridge'])
const RUN_ERROR_KINDS = new Set(['auth', 'empty', 'error', 'media_failed', 'risk'])
const PRIVATE_DIARY_KEYS = new Set(['private', 'private_diary', 'self_diary'])

export class StateError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'StateError'
  }
}

export function validateTimezone(timezone) {
  if (typeof timezone !== 'string' || !timezone.trim()) {
    throw new RangeError('timezone must be a non-empty IANA timezone name')
  }
  new Intl.DateTimeFormat('en-US', { timeZone: timezone })
}

export function zonedParts(epochMs, timezone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const map = {}
  for (const part of dtf.formatToParts(new Date(epochMs))) {
    if (part.type !== 'literal') map[part.type] = Number(part.value)
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  }
}

export function formatZonedDate(epochMs, timezone) {
  const p = zonedParts(epochMs, timezone)
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

export function formatZonedIso(epochMs, timezone) {
  const p = zonedParts(epochMs, timezone)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  const offsetMin = Math.round((asUtc - Math.floor(epochMs / 1000) * 1000) / 60000)
  const sign = offsetMin >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMin)
  const oh = String(Math.floor(abs / 60)).padStart(2, '0')
  const om = String(abs % 60).padStart(2, '0')
  return (
    `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
    + `T${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:${String(p.second).padStart(2, '0')}`
    + `${sign}${oh}:${om}`
  )
}

function parseIsoDate(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error('day must be an ISO date string YYYY-MM-DD')
  }
  const [y, m, d] = day.split('-').map(Number)
  const check = new Date(Date.UTC(y, m - 1, d))
  if (
    check.getUTCFullYear() !== y
    || check.getUTCMonth() + 1 !== m
    || check.getUTCDate() !== d
  ) {
    throw new Error('day is not a valid calendar date')
  }
  return { y, m, d }
}

export function addDaysIso(day, deltaDays) {
  const { y, m, d } = parseIsoDate(day)
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays))
  return (
    `${String(dt.getUTCFullYear()).padStart(4, '0')}-`
    + `${String(dt.getUTCMonth() + 1).padStart(2, '0')}-`
    + `${String(dt.getUTCDate()).padStart(2, '0')}`
  )
}

export function localWallToEpochSeconds(dateIso, hour, minute, timezone) {
  const { y, m, d } = parseIsoDate(dateIso)
  const targetUtc = Date.UTC(y, m - 1, d, hour, minute, 0)
  const offsetAt = (ms) => {
    const p = zonedParts(ms, timezone)
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000
  }
  const firstGuess = targetUtc - offsetAt(targetUtc)
  const secondGuess = targetUtc - offsetAt(firstGuess)
  return Math.floor(secondGuess / 1000)
}

function sampleUniqueSorted(total, k, randFloat) {
  const count = Math.min(total, k)
  const selected = new Set()
  for (let j = total - count; j < total; j += 1) {
    const t = Math.floor(randFloat() * (j + 1))
    if (selected.has(t)) selected.add(j)
    else selected.add(t)
  }
  return [...selected].sort((a, b) => a - b)
}

export function planDay(
  day,
  windows,
  timezone = 'Asia/Shanghai',
  wakeupsPerDay = 2,
  skipProbability = 0.3,
  rng = Math.random,
) {
  parseIsoDate(day)
  if (!Array.isArray(windows) || windows.length < 1 || windows.length > 30) {
    throw new Error('windows must contain between 1 and 30 time windows')
  }
  if (!Number.isInteger(wakeupsPerDay) || wakeupsPerDay < 1 || wakeupsPerDay > 12) {
    throw new Error('wakeupsPerDay must be an integer from 1 to 12')
  }
  if (
    typeof skipProbability !== 'number'
    || !Number.isFinite(skipProbability)
    || skipProbability < 0
    || skipProbability > 1
  ) {
    throw new Error('skipProbability must be between 0 and 1')
  }
  validateTimezone(timezone)

  const intervals = []
  for (const win of windows) {
    const match = typeof win === 'string'
      ? /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(win.trim())
      : null
    if (!match) throw new Error('Activity windows must use HH:MM-HH:MM')
    const [, shs, sms, ehs, ems] = match
    const sh = Number(shs)
    const sm = Number(sms)
    const eh = Number(ehs)
    const em = Number(ems)
    if (!(sh >= 0 && sh < 24 && sm >= 0 && sm < 60 && eh >= 0 && eh <= 24 && em >= 0 && em < 60)) {
      throw new Error('Activity window contains an invalid time')
    }
    if (eh === 24 && em !== 0) {
      throw new Error('24:00 is only valid as a window end')
    }
    const startMinutes = sh * 60 + sm
    const endMinutes = eh * 60 + em
    if (startMinutes === endMinutes) {
      throw new Error('Activity window start and end must differ')
    }
    const endDay = endMinutes <= startMinutes || eh === 24 ? addDaysIso(day, 1) : day
    const first = localWallToEpochSeconds(day, sh, sm, timezone)
    const last = localWallToEpochSeconds(endDay, eh % 24, em, timezone)
    if (last <= first) {
      throw new Error('Activity window has no elapsed time in this timezone')
    }
    intervals.push([first, last])
  }

  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged = []
  for (const [first, last] of intervals) {
    if (merged.length && first <= merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], last)
    } else {
      merged.push([first, last])
    }
  }

  const randFloat = typeof rng === 'function' ? rng : () => rng.random()
  const plan = {
    date: day,
    rest: randFloat() < skipProbability,
    slots: [],
  }
  if (plan.rest) return plan

  const total = merged.reduce((acc, [f, l]) => acc + (l - f), 0)
  for (let offset of sampleUniqueSorted(total, wakeupsPerDay, randFloat)) {
    for (const [first, last] of merged) {
      const length = last - first
      if (offset < length) {
        plan.slots.push({ at: first + offset, deadline: last, done: false })
        break
      }
      offset -= length
    }
  }
  return plan
}

export function protectSecretFile(filePath, { directory = false } = {}) {
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, directory ? 0o700 : 0o600)
    return
  }
  const options = { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  const sid = execFileSync(path.join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options)
    .match(/S-1-\d+(?:-\d+)+/)?.[0]
  if (!sid) throw new StateError('无法验证凭据文件权限')
  const permissions = directory ? '(OI)(CI)(F)' : '(F)'
  execFileSync(path.join(system, 'icacls.exe'), [filePath, '/inheritance:r', '/grant:r', '*' + sid + ':' + permissions, '/Q'], options)
}

export function atomicWriteText(filePath, text, { secret = false } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temp = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  )
  try {
    const fd = fs.openSync(temp, 'wx', 0o600)
    try {
      if (secret) protectSecretFile(temp)
      fs.writeFileSync(fd, text, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(temp, filePath)
  } catch (error) {
    throw new StateError('Atomic state write failed', { cause: error })
  } finally {
    if (fs.existsSync(temp)) {
      try { fs.unlinkSync(temp) } catch {}
    }
  }
}

function canonicalLocation(location) {
  try {
    return fs.realpathSync.native(location)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const parent = path.dirname(location)
    return parent === location ? location : path.join(canonicalLocation(parent), path.basename(location))
  }
}

function isWithin(directory, location) {
  const relative = path.relative(directory, location)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

function ensureDiaryDirectory(dir, mode) {
  const metadata = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!metadata) fs.mkdirSync(dir, { mode })
  else if (!metadata.isDirectory()) throw new StateError('Diary archive must use real directories')
}

export class StateStore {
  static SHARE_RETENTION_DAYS = 100
  static DIARY_LIMIT = 1000
  static DIARY_ENTRY_LIMIT = 32768
  static BRIDGE_INTERACTION_LIMIT = 30
  static DM_INTERACTION_LIMIT = 30
  static DM_REPLIED_KEY_LIMIT = 512

  constructor(stateFilePath, { diaryOptions = {}, log = null } = {}) {
    this.path = path.resolve(stateFilePath)
    this.dir = path.dirname(this.path)
    this.diaryPath = path.join(this.dir, 'diary.jsonl')
    this.runErrorsPath = path.join(this.dir, 'run_errors.jsonl')
    this.diaryDir = path.join(this.dir, 'diary')
    this._diaryOptions = typeof diaryOptions === 'function' ? diaryOptions : () => diaryOptions
    this._diaryDirty = false
    this._log = log
    this.data = {
      version: 1,
      learned_likes: [],
      likes: [],
      dislikes: [],
      owner_mid: '',
      owner_name: '',
      plans: {},
      last_browse_at: 0,
      pause_until: 0,
      shares: [],
      astrbot_chat_turns: {},
      astrbot_interactions: [],
      dm_owner_mid: '',
      dm_self_mid: '',
      dm_last_seqno: null,
      dm_replied_keys: [],
      dm_reply_days: {},
      dm_interactions: [],
      seen: {},
      last_error: '',
    }
    fs.mkdirSync(this.dir, { recursive: true })
    if (fs.existsSync(this.path)) {
      try {
        const stored = JSON.parse(fs.readFileSync(this.path, 'utf8'))
        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
          throw new Error('State root must be an object')
        }
        Object.assign(this.data, stored)
        this._migrateLegacyInPlace()
        this._validate()
      } catch (error) {
        throw new StateError('Cannot load state safely; original file was preserved', { cause: error })
      }
    }
    if (fs.existsSync(this.diaryPath)) {
      try {
        this.rebuildDiary()
      } catch (error) {
        this._warnDiary('diary archive initialization failed', error)
      }
    }
  }

  _migrateLegacyInPlace() {
    if (Array.isArray(this.data.shares)) {
      for (const share of this.data.shares) {
        if (share && typeof share === 'object' && !Array.isArray(share) && share.channel === undefined) {
          share.channel = 'bili_dm'
        }
      }
    }
    if (this.data.astrbot_chat_turns === undefined) {
      this.data.astrbot_chat_turns = {}
    }
    if (this.data.astrbot_interactions === undefined) {
      this.data.astrbot_interactions = []
    }
  }

  _validate() {
    if (this.data.version !== 1) throw new Error('Unsupported state version')
    for (const key of ['learned_likes', 'likes', 'dislikes']) {
      const value = this.data[key]
      if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
        throw new Error(`Invalid state field: ${key}`)
      }
    }
    if (typeof this.data.owner_mid !== 'string') throw new Error('Invalid owner_mid')
    if (!this.data.plans || typeof this.data.plans !== 'object' || Array.isArray(this.data.plans)) {
      throw new Error('Invalid plans')
    }
    for (const key of ['last_browse_at', 'pause_until']) {
      const value = this.data[key]
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`Invalid state field: ${key}`)
      }
    }
    const shares = this.data.shares
    if (!Array.isArray(shares)) throw new Error('Invalid share reservations')
    const ids = new Set()
    for (const share of shares) {
      if (!share || typeof share !== 'object' || Array.isArray(share)) {
        throw new Error('Invalid share reservation')
      }
      if (typeof share.id !== 'string' || !share.id || ids.has(share.id)) {
        throw new Error('Invalid share reservation ID')
      }
      ids.add(share.id)
      if (typeof share.bvid !== 'string' || !share.bvid) {
        throw new Error('Invalid share video ID')
      }
      if (typeof share.at !== 'number' || !Number.isFinite(share.at)) {
        throw new Error('Invalid share timestamp')
      }
      if (share.status !== 'pending' && share.status !== 'sent') {
        throw new Error('Invalid share status')
      }
      const ch = share.channel ?? 'bili_dm'
      if (!SHARE_CHANNELS.includes(ch)) {
        throw new Error(`Invalid share channel: ${ch}`)
      }
    }

    const turns = this.data.astrbot_chat_turns
    if (!turns || typeof turns !== 'object' || Array.isArray(turns)) {
      throw new Error('Invalid astrbot_chat_turns')
    }
    for (const [dayKey, cnt] of Object.entries(turns)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey) || !Number.isInteger(cnt) || cnt < 0) {
        throw new Error('Invalid astrbot_chat_turns entry')
      }
    }

    if (!Array.isArray(this.data.astrbot_interactions)) {
      throw new Error('Invalid astrbot_interactions')
    }

    for (const mid of [this.data.dm_owner_mid, this.data.dm_self_mid]) {
      if (typeof mid !== 'string' || (mid !== '' && !/^[1-9]\d{0,19}$/.test(mid))) {
        throw new Error('Invalid DM binding')
      }
    }
    const seqno = this.data.dm_last_seqno
    if (seqno !== null && (typeof seqno !== 'string' || !/^(?:0|[1-9]\d{0,19})$/.test(seqno))) {
      throw new Error('Invalid DM cursor')
    }
    const keys = this.data.dm_replied_keys
    if (
      !Array.isArray(keys)
      || keys.length > StateStore.DM_REPLIED_KEY_LIMIT
      || keys.some(key => typeof key !== 'string' || !/^(?:msg|seq):[1-9]\d{0,19}$/.test(key))
    ) {
      throw new Error('Invalid DM reply keys')
    }
    const days = this.data.dm_reply_days
    if (!days || typeof days !== 'object' || Array.isArray(days) || Object.keys(days).length > 15) {
      throw new Error('Invalid DM daily reply counts')
    }
    for (const [day, count] of Object.entries(days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isInteger(count) || count < 0 || count > 100) {
        throw new Error('Invalid DM daily reply count')
      }
    }
    const interactions = this.data.dm_interactions
    if (!Array.isArray(interactions) || interactions.length > StateStore.DM_INTERACTION_LIMIT) {
      throw new Error('Invalid DM interaction list')
    }
    for (const record of interactions) {
      if (
        !record || typeof record !== 'object'
        || typeof record.key !== 'string' || !/^(?:msg|seq):[1-9]\d{0,19}$/.test(record.key)
        || typeof record.at !== 'string' || record.at.length > 40
        || typeof record.text !== 'string' || record.text.length > 1000
        || typeof record.reply !== 'string' || record.reply.length > 450
        || typeof record.topic !== 'string' || record.topic.length > 120
        || typeof record.bvid !== 'string' || (record.bvid !== '' && !/^BV[0-9A-Za-z]{10}$/.test(record.bvid))
        || !['sent', 'uncertain'].includes(record.status)
      ) {
        throw new Error('Invalid DM interaction record')
      }
    }
  }

  save() {
    let payload
    try {
      this._migrateLegacyInPlace()
      this._validate()
      payload = JSON.stringify(this.data, null, 2)
    } catch (error) {
      throw new StateError('Refusing to save invalid state', { cause: error })
    }
    atomicWriteText(this.path, payload + '\n')
  }

  canShare(
    bvid,
    nowSec,
    timezone = 'Asia/Shanghai',
    {
      channel = 'bili_dm',
      dailyLimit = 3,
      dedupDays = 7,
      cooldownMinutes = 60,
    } = {},
  ) {
    if (typeof bvid !== 'string' || !bvid) throw new Error('bvid must be non-empty')
    if (!SHARE_CHANNELS.includes(channel)) throw new Error(`Unsupported channel: ${channel}`)
    if (typeof nowSec !== 'number' || !Number.isFinite(nowSec)) throw new Error('nowSec must be finite')
    if (!Number.isInteger(dailyLimit) || dailyLimit < 0) throw new Error('dailyLimit must be non-negative integer')
    if (!Number.isInteger(dedupDays) || dedupDays < 1 || dedupDays > 90) {
      throw new Error('dedupDays must be an integer from 1 to 90')
    }
    if (typeof cooldownMinutes !== 'number' || cooldownMinutes < 0 || cooldownMinutes > 1440) {
      throw new Error('cooldownMinutes must be between 0 and 1440')
    }
    validateTimezone(timezone)
    this._validate()

    const todayStr = formatZonedDate(nowSec * 1000, timezone)
    const channelShares = this.data.shares.filter(item => (item.channel || 'bili_dm') === channel)
    let todayCount = 0
    for (const item of channelShares) {
      if (formatZonedDate(item.at * 1000, timezone) === todayStr) todayCount += 1
    }
    if (todayCount >= dailyLimit) return false

    for (const item of channelShares) {
      const elapsed = nowSec - item.at
      if (elapsed < cooldownMinutes * 60) return false
      if (item.bvid === bvid && elapsed < dedupDays * 86400) return false
    }
    return true
  }

  hasSharedVideoRecently(bvid, nowSec, { channel = 'bili_dm', withinDays = 7 } = {}) {
    return this.data.shares.some(
      item =>
        (item.channel || 'bili_dm') === channel
        && item.bvid === bvid
        && nowSec - item.at < withinDays * 86400,
    )
  }

  todayShareCount(nowSec, timezone = 'Asia/Shanghai', channel = 'bili_dm') {
    const todayStr = formatZonedDate(nowSec * 1000, timezone)
    return (this.data.shares || []).filter(
      item =>
        (item.channel || 'bili_dm') === channel
        && formatZonedDate(item.at * 1000, timezone) === todayStr,
    ).length
  }

  reserveShare(bvid, nowSec, channel = 'bili_dm') {
    if (typeof bvid !== 'string' || !bvid) throw new Error('bvid must be non-empty')
    if (!SHARE_CHANNELS.includes(channel)) throw new Error(`Unsupported channel: ${channel}`)
    if (typeof nowSec !== 'number' || !Number.isFinite(nowSec)) throw new Error('nowSec must be finite')
    const original = [...this.data.shares]
    const cutoff = nowSec - StateStore.SHARE_RETENTION_DAYS * 86400
    const reservation = crypto.randomUUID().replace(/-/g, '')
    this.data.shares = original.filter(item => item.at >= cutoff)
    this.data.shares.push({
      id: reservation,
      bvid,
      at: nowSec,
      status: 'pending',
      channel,
    })
    try {
      this.save()
    } catch (error) {
      this.data.shares = original
      throw error
    }
    return reservation
  }

  finishShare(reservationId, success) {
    if (typeof success !== 'boolean') {
      throw new Error('Delivery success must be explicitly true or false')
    }
    const original = JSON.parse(JSON.stringify(this.data.shares))
    const entry = this.data.shares.find(item => item.id === reservationId)
    if (!entry) throw new Error('Unknown share reservation')
    if (entry.status === 'sent' && !success) {
      throw new Error('A confirmed delivery cannot be released')
    }
    if (success) {
      entry.status = 'sent'
    } else {
      this.data.shares = this.data.shares.filter(item => item.id !== reservationId)
    }
    try {
      this.save()
    } catch (error) {
      this.data.shares = original
      throw error
    }
  }

  todayBridgeChatTurns(nowMs, timezone = 'Asia/Shanghai') {
    const today = formatZonedDate(nowMs, timezone)
    return Number(this.data.astrbot_chat_turns?.[today] || 0)
  }

  consumeBridgeChatTurn(nowMs, timezone = 'Asia/Shanghai', count = 1) {
    if (!Number.isInteger(count) || count < 1) return
    const today = formatZonedDate(nowMs, timezone)
    const cutoff = addDaysIso(today, -14)
    const turns = { ...(this.data.astrbot_chat_turns || {}) }
    for (const dayKey of Object.keys(turns)) {
      if (dayKey < cutoff) delete turns[dayKey]
    }
    turns[today] = Number(turns[today] || 0) + count
    this.data.astrbot_chat_turns = turns
    this.save()
  }

  appendBridgeInteraction(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('Bridge interaction record must be an object')
    }
    const list = Array.isArray(this.data.astrbot_interactions) ? [...this.data.astrbot_interactions] : []
    list.push(record)
    this.data.astrbot_interactions = list.slice(-StateStore.BRIDGE_INTERACTION_LIMIT)
    this.save()
  }

  recentBridgeInteractions(limit = 5) {
    const cap = Math.max(0, Math.min(StateStore.BRIDGE_INTERACTION_LIMIT, Math.trunc(Number(limit) || 5)))
    if (cap === 0) return []
    return (this.data.astrbot_interactions || []).slice(-cap)
  }

  _saveDmFields(fields) {
    const original = Object.fromEntries(Object.keys(fields).map(key => [key, this.data[key]]))
    Object.assign(this.data, fields)
    try {
      this.save()
    } catch (error) {
      Object.assign(this.data, original)
      throw error
    }
  }

  bindDmOwner(mid) {
    if (this.data.dm_owner_mid === mid) return
    this._saveDmFields({
      dm_owner_mid: mid,
      dm_self_mid: '',
      dm_last_seqno: null,
      dm_replied_keys: [],
      dm_interactions: [],
    })
  }

  setDmBaseline(selfMid, seqno) {
    this._saveDmFields({
      dm_self_mid: selfMid,
      dm_last_seqno: seqno,
      dm_replied_keys: [],
      dm_interactions: [],
    })
  }

  advanceDmCursor(seqno) {
    const current = this.data.dm_last_seqno
    if (current === null || BigInt(seqno) > BigInt(current)) {
      this._saveDmFields({ dm_last_seqno: seqno })
    }
  }

  todayDmReplyCount(nowMs, timezone = 'Asia/Shanghai') {
    return this.data.dm_reply_days[formatZonedDate(nowMs, timezone)] || 0
  }

  reserveDmReply(key, day, limit) {
    const count = this.data.dm_reply_days[day] || 0
    if (count >= limit || this.data.dm_replied_keys.includes(key)) return false
    const cutoff = addDaysIso(day, -14)
    const days = Object.fromEntries(Object.entries(this.data.dm_reply_days)
      .filter(([date]) => date >= cutoff && date <= day))
    days[day] = count + 1
    this._saveDmFields({
      dm_replied_keys: [...this.data.dm_replied_keys, key].slice(-StateStore.DM_REPLIED_KEY_LIMIT),
      dm_reply_days: days,
    })
    return true
  }

  finishDmReply(ownerMid, selfMid, day, message, record) {
    const sameSession = this.data.dm_owner_mid === ownerMid && this.data.dm_self_mid === selfMid
    if (!record) {
      const days = { ...this.data.dm_reply_days }
      if (days[day]) days[day] -= 1
      const fields = { dm_reply_days: days }
      if (sameSession) fields.dm_replied_keys = this.data.dm_replied_keys.filter(key => key !== message.key)
      this._saveDmFields(fields)
    } else if (sameSession) {
      this._saveDmFields({
        dm_last_seqno: message.seqno,
        dm_interactions: [...this.data.dm_interactions, record].slice(-StateStore.DM_INTERACTION_LIMIT),
      })
    }
  }

  recentDmInteractions(ownerMid, limit = 5) {
    if (!ownerMid || this.data.dm_owner_mid !== ownerMid) return []
    const cap = Math.max(0, Math.min(StateStore.DM_INTERACTION_LIMIT, Math.trunc(Number(limit))))
    return cap > 0 ? this.data.dm_interactions.slice(-cap) : []
  }

  appendDiary(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Diary entry must be an object')
    }
    if (RUN_ERROR_KINDS.has(entry.kind)) {
      this.appendRunError({ at: entry.at, kind: entry.kind })
      return
    }
    const encoded = JSON.stringify(entry)
    if (Buffer.byteLength(encoded, 'utf8') > StateStore.DIARY_ENTRY_LIMIT) {
      throw new Error('Diary entry exceeds 32 KiB')
    }
    const entries = this._readDiaryLines(this.diaryPath).slice(-(StateStore.DIARY_LIMIT - 1))
    entries.push(entry)
    const payload = entries.map(item => JSON.stringify(item) + '\n').join('')
    atomicWriteText(this.diaryPath, payload)
    if (diaryKind(entry)) {
      try {
        const options = this._diaryOptions()
        const stamp = formatDiaryTime(entry.at, options.timezone)
        if (stamp) {
          this._writeDiaryViews(entries, options, this._diaryDirty ? '' : stamp.slice(0, 7))
          this._diaryDirty = false
        }
      } catch (error) {
        this._diaryDirty = true
        this._warnDiary('diary archive update failed', error)
      }
    }
  }

  appendRunError({ at, kind, errorType } = {}) {
    if (!RUN_ERROR_KINDS.has(kind)) throw new Error('Unknown browse diagnostic kind')
    const timestamp = typeof at === 'string' && formatDiaryTime(at, 'UTC') ? at : new Date().toISOString()
    const record = { at: timestamp, kind }
    if (errorType) record.error_type = safeErrorType(errorType)
    try {
      const entries = this._readDiaryLines(this.runErrorsPath)
      entries.push(record)
      atomicWriteText(this.runErrorsPath, entries.slice(-StateStore.DIARY_LIMIT).map(item => JSON.stringify(item) + '\n').join(''))
    } catch (error) {
      this._warnDiary('browse diagnostic log update failed', error)
    }
  }

  _warnDiary(message, error) {
    try { this._log?.(message + ': ' + safeErrorType(error?.name)) } catch {}
  }

  _readDiaryLines(filePath) {
    if (!fs.existsSync(filePath)) return []
    try {
      const stat = fs.statSync(filePath)
      if (stat.size > (StateStore.DIARY_ENTRY_LIMIT + 1) * StateStore.DIARY_LIMIT) {
        throw new Error('Diary file exceeds size limit')
      }
      const entries = []
      const lines = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
      for (const line of lines) {
        if (!line.trim()) continue
        const entry = JSON.parse(line)
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new Error('Diary entry must be an object')
        }
        entries.push(entry)
      }
      return entries
    } catch (error) {
      throw new StateError('Cannot read diary safely; original file was preserved', { cause: error })
    }
  }

  rebuildDiary() {
    this._diaryDirty = true
    const months = this._writeDiaryViews(this._readDiaryLines(this.diaryPath), this._diaryOptions())
    this._diaryDirty = false
    return months
  }

  _writeDiaryViews(entries, options, month = '') {
    const monthly = new Map()
    for (const entry of entries) {
      if (!diaryKind(entry)) continue
      const stamp = formatDiaryTime(entry.at, options.timezone)
      const key = stamp.slice(0, 7)
      if (!/^\d{4}-\d\d$/.test(key) || (month && key !== month)) continue
      if (!monthly.has(key)) monthly.set(key, [])
      monthly.get(key).push({ entry, stamp })
    }
    if (!monthly.size) return 0

    const archive = path.join(fs.realpathSync.native(this.dir), 'diary')
    const workspace = canonicalLocation(path.resolve(options.workspaceDir || path.join(this.dir, 'companion')))
    if (isWithin(workspace, archive) || isWithin(archive, workspace)) {
      throw new StateError('Diary archive overlaps the companion workspace')
    }
    ensureDiaryDirectory(archive, 0o755)

    for (const includePrivate of [false, true]) {
      const dir = path.join(archive, includePrivate ? 'private' : 'public')
      ensureDiaryDirectory(dir, includePrivate ? 0o700 : 0o755)
      if (includePrivate) protectSecretFile(dir, { directory: true })
      for (const [key, rows] of monthly) {
        const content = rows.map(({ entry, stamp }) =>
          renderDiary(entry, { ...options, stamp, includePrivate, markdown: true })).filter(Boolean).join('\n\n')
        const target = path.join(dir, key + '.md')
        const file = fs.lstatSync(target, { throwIfNoEntry: false })
        if (file && (!file.isFile() || file.nlink !== 1)) throw new StateError('Diary view must be a regular file')
        const payload = content ? content + '\n' : ''
        if (!file && !payload) continue
        const secureMode = !includePrivate || process.platform === 'win32' || (file?.mode & 0o777) === 0o600
        if (file && secureMode && fs.readFileSync(target, 'utf8') === payload) continue
        atomicWriteText(target, payload, { secret: includePrivate })
      }
    }
    return monthly.size
  }

  recentDiary(limit = 10, { includePrivate = false } = {}) {
    if (!Number.isInteger(limit) || limit < 0 || limit > StateStore.DIARY_LIMIT) {
      throw new Error('Diary limit must be between 0 and 1000')
    }
    if (limit === 0) return []
    const entries = this._readDiaryLines(this.diaryPath).filter(entry => diaryKind(entry)).slice(-limit)
    return includePrivate ? entries
      : JSON.parse(JSON.stringify(entries, (key, value) => PRIVATE_DIARY_KEYS.has(key) ? undefined : value))
  }

  recentDiaries(limit = 3) {
    return this.recentDiary(limit, { includePrivate: true })
  }
}
