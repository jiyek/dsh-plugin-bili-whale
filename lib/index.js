/**
 * DeepSeek Harness plugin entry for Bili Whale (B站养鱼 · 双通道 B站私信 + AstrBot 桥接版).
 *
 * Provides:
 *  - Autonomous browsing schedule and independent owner DM polling
 *  - Slash commands: /biliwhale and /whale
 *  - Agent LLM tools for browsing, diaries, interactions, and taste
 *  - Trusted Web Settings API: /dsh-bili-whale/api/* (paired with lib/client.js)
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AstrBotBridgeClient } from './astrbot.js'
import {
  AuthenticationError,
  BilibiliClient,
  RiskControlError,
} from './bilibili.js'
import { appendDmDiary, companionWorkspaceDir, readCompanionMemory } from './companion.js'
import { renderDiary, safeErrorType } from './diary.js'
import { DmPoller } from './dm.js'
import { cleanText, WhaleEngine } from './engine.js'
import {
  createHostGenerate,
  createHostVision,
  createWhisperTranscribe,
  resolveModelRoute,
  resolveSttToken,
} from './llm-bridge.js'
import { MediaAnalyzer, resolveExecutable } from './media.js'
import { QrAuth, QrAuthError } from './qr-auth.js'
import { DEFAULT_SETTINGS, SECRET_KEYS, Settings } from './settings.js'
import { atomicWriteText, formatZonedDate, formatZonedIso, StateStore } from './state.js'

const SENSITIVE_COOKIE_KEYS = new Set([
  'sessdata', 'bili_jct', 'buvid3', 'buvid4', 'buvid_fp', 'dedeuserid__ckmd5',
  'ac_time_value', 'sid', 'access_key', 'access_token', 'refresh_token', 'bili_ticket',
])
const REDACTED_CREDENTIAL = '[凭据已隐藏]'

function sensitiveCookieValues(header) {
  const values = []
  for (const pair of header.split(';')) {
    const equals = pair.indexOf('=')
    if (equals < 1 || !SENSITIVE_COOKIE_KEYS.has(pair.slice(0, equals).trim().toLowerCase())) continue
    values.push(pair.slice(equals + 1).trim().replace(/^(['"])(.*)\1$/u, '$2'))
  }
  return values
}

function credentialSpellings(values) {
  return [...new Set(values.filter(Boolean).flatMap(value => [value, JSON.stringify(value).slice(1, -1)]))]
    .sort((a, b) => b.length - a.length)
}

function readJsonObject(filePath) {
  if (!fs.existsSync(filePath)) return {}
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON object in ${path.basename(filePath)}`)
  }
  return parsed
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function readRequestBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体超过上限'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function readJsonBody(req) {
  const raw = await readRequestBody(req)
  try {
    return JSON.parse(raw || '{}')
  } catch {
    throw new Error('请求体 JSON 格式无效')
  }
}

function isLoopbackHost(req) {
  const hostHeader = String(req.headers?.host ?? '').toLowerCase()
  const host = hostHeader.startsWith('[')
    ? hostHeader.slice(0, hostHeader.indexOf(']') + 1)
    : hostHeader.split(':')[0]
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
}

export function createWhaleController(ctx, options = {}) {
  const dshHome = options.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const dataDir = path.resolve(options.dataDir || path.join(dshHome, 'bili-whale-dm'))
  fs.mkdirSync(dataDir, { recursive: true })

  const settingsFile = path.join(dataDir, 'settings.json')
  const credentialsFile = path.join(dataDir, 'credentials.json')
  const stateFile = path.join(dataDir, 'state.json')

  const emptySecrets = () => ({
    cookie: '',
    sessdata: '',
    bili_jct: '',
    buvid3: '',
    stt_api_key: '',
    astrbot_token: '',
  })

  const loadSecrets = () => {
    try {
      const stored = readJsonObject(credentialsFile)
      const out = emptySecrets()
      for (const k of SECRET_KEYS) {
        out[k] = typeof stored[k] === 'string' ? stored[k] : ''
      }
      return out
    } catch {
      return emptySecrets()
    }
  }

  const loadPublicConfig = () => {
    try {
      return readJsonObject(settingsFile)
    } catch {
      return {}
    }
  }

  let currentSecrets = loadSecrets()
  for (const key of SECRET_KEYS) {
    if (typeof options.initialSecrets?.[key] === 'string') currentSecrets[key] = options.initialSecrets[key]
  }
  const storedConfig = loadPublicConfig()
  const initialConfig = { ...storedConfig, ...(options.initialSettings || {}) }
  const hasLegacySecrets = SECRET_KEYS.some(key => Object.hasOwn(storedConfig, key))
  if (hasLegacySecrets) {
    for (const key of SECRET_KEYS) {
      if (!currentSecrets[key] && typeof storedConfig[key] === 'string') currentSecrets[key] = storedConfig[key].trim()
      delete storedConfig[key]
    }
  }
  let currentSettings = Settings.fromMapping(
    initialConfig,
    currentSecrets,
  )
  if (hasLegacySecrets) {
    atomicWriteText(credentialsFile, JSON.stringify(currentSecrets, null, 2) + '\n', { secret: true })
    atomicWriteText(settingsFile, JSON.stringify(storedConfig, null, 2) + '\n')
  }

  // The retired client could cache its automatically generated anonymous fingerprint here.
  const oldFingerprint = path.join(dataDir, 'buvid.json')
  try {
    if (fs.lstatSync(oldFingerprint).isFile()) {
      const cached = readJsonObject(oldFingerprint)
      if (typeof cached.buvid3 === 'string' && typeof cached.at === 'string') fs.unlinkSync(oldFingerprint)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') ctx?.logger?.warn?.('[bili-whale] 未能清理旧的 B 站匿名指纹缓存')
  }

  const store = new StateStore(stateFile, {
    diaryOptions: () => ({
      timezone: currentSettings.timezone,
      workspaceDir: companionWorkspaceDir(currentSettings, dataDir),
      redact,
    }),
    log: logWarn,
  })
  if (currentSettings.owner_mid && !store.data.owner_mid) {
    store.data.owner_mid = currentSettings.owner_mid
    store.data.owner_name = currentSettings.owner_name
    store.save()
  } else if (!Object.hasOwn(initialConfig, 'owner_mid') && store.data.owner_mid) {
    currentSettings = Settings.fromMapping(
      { ...currentSettings.toPublicObject(), owner_mid: store.data.owner_mid },
      currentSecrets,
    )
  }
  store.data.owner_mid = currentSettings.owner_mid
  store.bindDmOwner(currentSettings.owner_mid)

  const cred0 = currentSettings.bilibiliCredentials()
  const client = options.client || new BilibiliClient({
    cookie: cred0.cookieHeader,
    biliJct: cred0.biliJct,
    buvid3: cred0.buvid3,
    requestInterval: currentSettings.request_interval,
    fetch: options.fetch || null,
    dataDir,
  })

  const astrbot = options.astrbot || new AstrBotBridgeClient({
    baseUrl: currentSettings.astrbot_base_url,
    token: currentSettings.astrbotToken(),
    fetch: options.fetch || null,
    sanitizePayload: redactPayload,
  })

  let closed = false
  const rootAbort = new AbortController()
  const browseTasks = new Set()
  let nextDmPollMs = 0
  let dmTask = null

  function redact(text) {
    if (typeof text !== 'string') return text
    const cred = currentSettings.bilibiliCredentials()
    const headers = [cred.cookieHeader, currentSecrets.cookie.trim()]
    for (const header of credentialSpellings(headers)) {
      text = text.replaceAll(header, REDACTED_CREDENTIAL)
    }
    // Bare numbers the size of Bilibili UIDs are indistinguishable from public IDs and flags.
    const values = [
      ...SECRET_KEYS.filter(key => key !== 'cookie').map(key => currentSecrets[key].trim()),
      cred.sessdata, cred.biliJct, cred.buvid3,
      currentSettings.sttApiKey(), currentSettings.astrbotToken(),
      ...headers.flatMap(sensitiveCookieValues),
    ].filter(value => value.length >= 6 && !/^[+-]?\d{1,20}$/u.test(value))
    for (const secret of credentialSpellings(values)) {
      // An alphanumeric fragment can be part of a BV identifier.
      const match = /^[A-Za-z0-9]{6,12}$/u.test(secret)
        ? new RegExp('(?<![A-Za-z0-9])' + secret + '(?![A-Za-z0-9])', 'gu')
        : secret
      text = text.replaceAll(match, REDACTED_CREDENTIAL)
    }
    return text
  }

  function redactPayload(value) {
    if (Array.isArray(value)) return value.map(redactPayload)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactPayload(item)]))
    }
    return redact(value)
  }

  async function inCompanionWorkspace(workingDirectory, invocation) {
    if (!invocation?.agent || typeof workingDirectory?.ensure !== 'function') return false
    try {
      const cwd = await workingDirectory.ensure(invocation.agent, invocation.signal)
      const [actual, expected] = await Promise.all([
        fs.promises.realpath(cwd),
        fs.promises.realpath(companionWorkspaceDir(currentSettings, dataDir)),
      ])
      return process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected
    } catch {
      return false
    }
  }

  function logWarn(msg) {
    try {
      if (ctx?.logger?.warn) ctx.logger.warn(`[bili-whale] ${redact(msg)}`)
    } catch {}
  }

  const hostGenerate = options.generate || createHostGenerate(ctx, () => currentSettings, { sanitize: redact })
  const generateFn = async (prompt, system, opts) => redact(await hostGenerate(redact(prompt), redact(system), opts))
  const readMemory = async (cfg) => redact(await readCompanionMemory(cfg, dataDir))
  const hostVision = options.vision || createHostVision(ctx, () => currentSettings)
  const visionFn = async (prompt, images, opts) => redact(await hostVision(redact(prompt), images, opts))
  const transcribeFn = options.transcribe || createWhisperTranscribe(
    () => currentSettings,
    options.fetch ? { fetch: options.fetch } : {},
  )
  const analyzer = new MediaAnalyzer(() => currentSettings, client, visionFn, transcribeFn)

  const sendDmDelivery = async (targetMid, text, { signal, canSend } = {}) => {
    if (closed) return { status: 'rejected', error: '养鱼插件已停止' }
    const expectedMid = String(currentSettings.owner_mid || store.data.owner_mid || '').trim()
    if (!expectedMid || String(targetMid) !== expectedMid) {
      return { status: 'rejected', error: '私信目标与已绑定的用户 UID 不一致' }
    }
    if (canSend && !canSend()) return { status: 'rejected' }
    const safeText = redact(text)
    if (options.send) return options.send(expectedMid, safeText, { signal, canSend })
    const res = await client.sendDm(expectedMid, safeText, {
      requireMutualFollow: currentSettings.require_mutual_follow,
      signal,
      canSend,
    })
    return { status: 'sent', msgKey: res.msgKey }
  }

  const engine = new WhaleEngine({
    settings: () => currentSettings,
    store,
    client,
    astrbot,
    generate: generateFn,
    send: sendDmDelivery,
    analyze: (video, opts) => analyzer.analyze(video, opts),
    readMemory,
    redact,
    nowMs: options.nowMs || (() => Date.now()),
    rng: options.rng || Math.random,
    log: logWarn,
  })

  const dmPoller = new DmPoller({
    settings: () => currentSettings,
    store,
    client,
    generate: generateFn,
    send: sendDmDelivery,
    readMemory,
    redact,
    archiveInteraction: (cfg, entry) => appendDmDiary(cfg, entry, dataDir),
    nowMs: () => engine.nowMs(),
    log: logWarn,
  })

  function pollDmIfDue() {
    const now = engine.nowMs()
    if (closed || dmTask || now < nextDmPollMs) return
    nextDmPollMs = now + currentSettings.bili_dm_poll_seconds * 1000
    dmTask = dmPoller.poll({ signal: rootAbort.signal }).finally(() => { dmTask = null })
    return dmTask
  }

  function persistSettingsAndSecrets(nextSettings, nextSecrets) {
    atomicWriteText(credentialsFile, JSON.stringify(nextSecrets, null, 2) + '\n', { secret: true })
    atomicWriteText(settingsFile, JSON.stringify(nextSettings.toPublicObject(), null, 2) + '\n')
  }

  function updateConfig(partialConfig = {}, partialSecrets = {}, { clearCredentials = false } = {}) {
    const prev = currentSettings
    const basePublic = {
      ...prev.toPublicObject(),
      ...partialConfig,
    }
    for (const k of SECRET_KEYS) delete basePublic[k]

    const nextSecrets = clearCredentials ? emptySecrets() : { ...currentSecrets }
    for (const k of SECRET_KEYS) {
      const incoming = partialSecrets?.[k] ?? partialConfig?.[k]
      if (typeof incoming === 'string' && incoming.trim() !== '') {
        nextSecrets[k] = incoming.trim()
      }
    }
    if (partialSecrets?.replaceBiliAuth === true) {
      nextSecrets.cookie = String(partialSecrets.cookie ?? '').trim()
      nextSecrets.sessdata = String(partialSecrets.sessdata ?? '').trim()
      nextSecrets.bili_jct = String(partialSecrets.bili_jct ?? '').trim()
      nextSecrets.buvid3 = String(partialSecrets.buvid3 ?? '').trim()
    }

    const validated = Settings.fromMapping(basePublic, nextSecrets)
    persistSettingsAndSecrets(validated, nextSecrets)
    currentSecrets = nextSecrets
    currentSettings = validated

    const cred = currentSettings.bilibiliCredentials()
    client.updateCredentials({
      cookie: cred.cookieHeader,
      biliJct: cred.biliJct,
      buvid3: cred.buvid3,
    })
    client._intervalMs = Math.max(client._ownsFetch ? 300 : 0, currentSettings.request_interval * 1000)

    astrbot.updateConnection({
      baseUrl: currentSettings.astrbot_base_url,
      token: currentSettings.astrbotToken(),
    })

    store.data.owner_mid = currentSettings.owner_mid
    store.data.owner_name = currentSettings.owner_name
    store.bindDmOwner(currentSettings.owner_mid)
    if (['owner_mid', 'bili_dm_enabled', 'bili_dm_reply_enabled', 'bili_dm_poll_seconds', 'bili_dm_daily_reply_limit']
      .some(key => prev[key] !== currentSettings[key]) || SECRET_KEYS.some(key => partialSecrets?.[key])) {
      nextDmPollMs = 0
    }
    if (typeof partialConfig.enabled === 'boolean') {
      store.data.active = partialConfig.enabled
    }

    const scheduleChanged = (
      JSON.stringify(prev.windows) !== JSON.stringify(currentSettings.windows)
      || prev.timezone !== currentSettings.timezone
      || prev.wakeups_per_day !== currentSettings.wakeups_per_day
      || prev.skip_probability !== currentSettings.skip_probability
    )
    if (scheduleChanged) {
      const today = formatZonedDate(engine.nowMs(), currentSettings.timezone)
      const todayPlan = store.data.plans?.[today]
      if (todayPlan && !(todayPlan.slots || []).some(s => s.done)) {
        delete store.data.plans[today]
      }
    }
    store.save()
    return currentSettings
  }

  function trackTask(promise) {
    browseTasks.add(promise)
    promise.finally(() => browseTasks.delete(promise)).catch(() => {})
    return promise
  }

  async function browseOnce(keyword = '') {
    if (closed) return '养鱼插件已停止。'
    return trackTask(engine.runOnce(keyword, { signal: rootAbort.signal }))
  }

  function startBackgroundBrowse(keyword = '') {
    if (closed) return { started: false, message: '养鱼插件已停止。' }
    const readiness = engine.channelReadiness()
    if (!readiness.anyReady) {
      return {
        started: false,
        message: '请先在 DSH「设置 → B站养鱼」配置至少一个分享通道（用户 B 站 UID，或开启AstrBot 角色 的 AstrBot 桥接）。',
      }
    }
    if (engine.busy || browseTasks.size > 0) {
      return { started: false, message: '正在处理 B 站浏览或分析任务，请等待当前一轮结束。' }
    }
    const task = trackTask(
      engine.runOnce(keyword, { signal: rootAbort.signal }).catch((err) => {
        if (!rootAbort.signal.aborted) {
          logWarn(`background browse error: ${err?.name || 'Error'}`)
        }
      }),
    )
    void task
    const targets = [
      readiness.biliReady ? `${currentSettings.owner_name}（B站私信）` : '',
      readiness.bridgeReady ? `${currentSettings.bot_name}（AstrBot）` : '',
    ].filter(Boolean).join(' / ')
    return {
      started: true,
      message: `已开始后台浏览与媒体分析${keyword ? `（关键词：${cleanText(keyword, 40)}）` : ''}，可能需要几分钟；好视频将按画像定向分享给 ${targets}，可用 /biliwhale 状态 或日记查看进展。`,
    }
  }

  function formatDiaryText({ includePrivate = false } = {}) {
    const sections = store.recentDiary(3, { includePrivate })
      .map(entry => renderDiary(entry, { includePrivate, timezone: currentSettings.timezone, redact }))
      .filter(Boolean)
    if (!sections.length) {
      return '还没有日记，刷过 B 站或休息后会留下记录。'
    }
    const header = includePrivate ? '自己的私密日记（仅应你的明确要求展示）' : '最近的日记（含与AstrBot 角色互动亮点）'
    return redact(`${header}\n\n${sections.join('\n\n')}`)
  }

  function formatDmHistoryText(limit = 5) {
    const count = Number.isInteger(limit) ? Math.min(8, Math.max(1, limit)) : 5
    const items = store.recentDmInteractions(currentSettings.owner_mid, count)
    if (!items.length) return '还没有已记录的 B 站私信对话。'
    const lines = items.slice().reverse().map((entry) => {
      const status = entry.status === 'uncertain' ? '（发送结果未确认）' : ''
      return `${cleanText(entry.at, 40)}${status}\n用户：${cleanText(entry.text, 180)}\nB站伴侣：${cleanText(entry.reply, 180)}`
    })
    return redact(lines.join('\n\n'))
  }

  function formatBridgeInteractionsText(limit = 5) {
    const items = store.recentBridgeInteractions(limit)
    if (!items.length) {
      return `还没有与${currentSettings.bot_name}的后台互动记录。开启 AstrBot 通道并刷到合适视频后会留下记录。`
    }
    const blocks = items.slice().reverse().map((item) => {
      const isTest = item.kind === 'test' || !item.bvid
      const header = isTest
        ? `${item.at || ''} · 【后台连通测试招呼】`
        : `${item.at || ''} · 《${cleanText(item.title, 100)}》(${item.bvid || ''})`
      const lines = [
        header,
        `摘要：${cleanText(item.highlight, 220)}${item.forwarded_to_qq ? ' [AstrBot 角色已顺手QQ转分享]' : ''}`,
      ]
      if (Array.isArray(item.transcript)) {
        for (const msg of item.transcript.slice(0, 10)) {
          lines.push(`  ${cleanText(msg.speaker, 30)}：${cleanText(msg.text, 240)}`)
        }
      }
      return lines.join('\n')
    })
    return redact(`最近的「${currentSettings.whale_name} ↔ ${currentSettings.bot_name}」后台交流记录\n\n${blocks.join('\n\n')}`)
  }

  function statusSnapshot() {
    const cfg = currentSettings
    const nowMs = engine.nowMs()
    const nowSec = nowMs / 1000
    const today = formatZonedDate(nowMs, cfg.timezone)
    const todayPlan = store.data.plans?.[today] || null
    const credSummary = cfg.credentialSummary()
    const readiness = engine.channelReadiness()
    const pauseLeftMin = store.data.pause_until > nowSec
      ? Math.ceil((store.data.pause_until - nowSec) / 60)
      : 0

    return {
      busy: engine.busy || browseTasks.size > 0,
      active: engine.active,
      whaleName: cfg.whale_name,
      shareRouteMode: cfg.share_route_mode,
      biliDmEnabled: cfg.bili_dm_enabled,
      biliDmReplyEnabled: cfg.bili_dm_reply_enabled,
      biliDmRepliesToday: store.todayDmReplyCount(nowMs, cfg.timezone),
      biliDmDailyReplyLimit: cfg.bili_dm_daily_reply_limit,
      biliReady: readiness.biliReady,
      ownerMid: engine.ownerMid,
      ownerName: cfg.owner_name || store.data.owner_name || '用户',
      selfMid: store.data.self_mid || '',
      selfName: store.data.self_name || '',
      astrbotEnabled: cfg.astrbot_enabled,
      astrbotBaseUrl: cfg.astrbot_base_url,
      bridgeReady: readiness.bridgeReady,
      botName: cfg.bot_name,
      bridgeChatEnabled: cfg.astrbot_chat_enabled,
      timezone: cfg.timezone,
      windows: cfg.windows,
      wakeupsPerDay: cfg.wakeups_per_day,
      skipProbability: cfg.skip_probability,
      today,
      todayPlan: todayPlan
        ? {
            rest: Boolean(todayPlan.rest),
            slots: (todayPlan.slots || []).map(s => ({
              at: formatZonedIso(s.at * 1000, cfg.timezone),
              done: Boolean(s.done),
              result: s.result || null,
            })),
          }
        : null,
      sharesToday: store.todayShareCount(nowSec, cfg.timezone, 'bili_dm'),
      dailyShareLimit: cfg.daily_share_limit,
      shareCooldownMinutes: cfg.share_cooldown_minutes,
      bridgeSharesToday: store.todayShareCount(nowSec, cfg.timezone, 'astrbot_bridge'),
      bridgeDailyShareLimit: cfg.astrbot_daily_share_limit,
      bridgeChatTurnsToday: store.todayBridgeChatTurns(nowMs, cfg.timezone),
      bridgeDailyChatTurnsLimit: cfg.astrbot_daily_chat_turns_limit,
      credentials: credSummary,
      requireLogin: cfg.require_login,
      requireMutualFollow: cfg.require_mutual_follow,
      mediaEnabled: cfg.media_enabled,
      requireMediaAnalysis: cfg.require_media_analysis,
      interests: engine.interests(),
      likes: store.data.likes || [],
      dislikes: engine.dislikes(),
      learnedLikes: store.data.learned_likes || [],
      pauseMinutesLeft: pauseLeftMin,
      lastError: redact(store.data.last_error || ''),
    }
  }

  function formatStatusText() {
    const s = statusSnapshot()
    const credDesc = s.credentials.configured
      ? `已配置（bili_jct ${s.credentials.validBiliJctFormat ? '有效格式' : s.credentials.hasBiliJct ? '格式异常' : '缺失'}）`
      : '未配置（可在设置页扫码或填写）'
    const biliChannelDesc = !s.biliDmEnabled
      ? '已关闭'
      : s.ownerMid
        ? `${s.ownerName}（UID: ${s.ownerMid}）· 今日 ${s.sharesToday}/${s.dailyShareLimit} 条`
        : '开启但尚未填 UID'
    const bridgeChannelDesc = !s.astrbotEnabled
      ? '未启用'
      : `${s.botName}（${s.astrbotBaseUrl || '未填地址'}，Token ${s.credentials.hasAstrbotToken ? '已配置' : '未配置'}）· 今日分享 ${s.bridgeSharesToday}/${s.bridgeDailyShareLimit} 条，追聊 ${s.bridgeChatTurnsToday}/${s.bridgeDailyChatTurnsLimit} 轮`
    const selfDesc = s.selfMid ? `${s.selfName || '已登录'}（UID: ${s.selfMid}）` : '尚未验证'
    const planDesc = s.todayPlan
      ? s.todayPlan.rest
        ? '今日随机休息'
        : s.todayPlan.slots.map(sl => `${sl.at.slice(11, 19)}${sl.done ? '✓' : ''}`).join('、') || '无槽位'
      : '待生成'

    return redact([
      `当前：${s.busy ? '正在浏览或分析' : '空闲'}${s.pauseMinutesLeft ? `（B站风控暂停剩余 ${s.pauseMinutesLeft} 分钟）` : ''}`,
      `自主浏览：${s.active ? '开启' : '关闭'}（分享路由模式：${s.shareRouteMode}）`,
      `养鱼账号：${selfDesc}`,
      `B站私信通道：${biliChannelDesc}`,
      `用户私信自动回复：${s.biliDmEnabled && s.biliDmReplyEnabled ? `开启，今日 ${s.biliDmRepliesToday}/${s.biliDmDailyReplyLimit} 条` : '关闭'}`,
      `AstrBot 桥接通道：${bridgeChannelDesc}`,
      `作息：${s.timezone}，${s.windows.join('、')}（今日计划：${planDesc}）`,
      `每天最多安排 ${s.wakeupsPerDay} 次浏览，休息概率 ${Math.round(s.skipProbability * 100)}%`,
      `B站登录凭据：${credDesc}；${s.requireLogin ? '要求登录' : '允许匿名'}`,
      `画面与音频：${s.mediaEnabled ? '开启' : '关闭'}；${s.requireMediaAnalysis ? '完整分析才分享' : '允许材料降级'}`,
      `兴趣：${s.interests.join('、') || '还在探索'}`,
      `最近情况：{${s.lastError || '正常'}}`.replace('{', '').replace(/\}$/, ''),
    ].join('\n'))
  }

  async function checkLoginAndRelation() {
    if (closed) return '养鱼插件尚未就绪。'
    if (engine.nowSec() < (store.data.pause_until || 0)) {
      return 'B 站请求处于暂停期，暂停结束后才能检查登录状态。'
    }
    try {
      const status = await trackTask(client.loginStatus({ signal: rootAbort.signal }))
      if (!status.logged_in) {
        return 'B 站未登录或登录态已过期，请在 DSH「设置 → B站养鱼」扫码登录或填写 Cookie。'
      }
      store.data.login_ok = true
      store.data.self_mid = String(status.mid)
      store.data.self_name = String(status.name)
      store.save()

      const lines = [
        `✓ B 站登录有效：${status.name}（UID: ${status.mid}）`,
        status.valid_csrf
          ? '✓ 私信凭据 bili_jct 已就绪'
          : '⚠️ 缺少有效的 32 位 bili_jct，将无法发送 B 站私信，请重新扫码或补齐 bili_jct',
      ]

      const ownerMid = engine.ownerMid
      if (!currentSettings.bili_dm_enabled) {
        lines.push('ℹ️ B 站私信通道当前已关闭')
      } else if (!ownerMid) {
        lines.push('⚠️ 尚未设置接收私信的用户 UID（可在设置页填写或使用 /biliwhale 绑定 <B站UID>）')
      } else if (ownerMid === String(status.mid)) {
        lines.push('✗ 当前登录账号与用户 UID 相同（不能给自己发私信！请用独立养鱼小号登录，填大号为用户 UID）')
      } else {
        try {
          const rel = await client.relationStatus(ownerMid, { signal: rootAbort.signal })
          if (rel.blocked) {
            lines.push(`✗ 与用户账号（${ownerMid}）存在拉黑关系，无法发私信`)
          } else if (rel.mutual) {
            lines.push(`✓ 与用户账号（${ownerMid}）已互相关注，B 站私信可畅通发送`)
          } else {
            lines.push(
              `⚠️ 与用户账号（${ownerMid}）尚未互相关注（鱼→主人：${rel.following ? '已关注' : '未关注'}；主人→鱼：${rel.followed_by === null ? '未知' : rel.followed_by ? '已关注' : '未关注'}）。建议双方互关避免 1 条打招呼私信限制。`,
            )
          }
        } catch (err) {
          lines.push(`关注关系查询未完成：${err?.message || '请稍后重试'}`)
        }
      }
      return lines.join('\n')
    } catch (err) {
      if (err instanceof RiskControlError) {
        store.data.pause_until = engine.nowSec() + currentSettings.risk_pause_minutes * 60
        store.save()
        return `登录检查遇到风控，已暂停请求 ${currentSettings.risk_pause_minutes} 分钟。`
      }
      if (err instanceof AuthenticationError) {
        store.data.login_ok = false
        store.save()
        return 'B 站登录状态已失效，请在「设置 → B站养鱼」重新扫码或更新 Cookie。'
      }
      return '登录检查失败，请检查网络与 Cookie 配置（不会回显凭据内容）。'
    }
  }

  async function sendTestDm() {
    if (closed) return { ok: false, message: '养鱼插件尚未就绪。' }
    const ownerMid = engine.ownerMid
    if (!ownerMid) {
      return { ok: false, message: '请先配置用户 B 站 UID（owner_mid）或执行 /biliwhale 绑定 <UID>。' }
    }
    if (engine.nowSec() < (store.data.pause_until || 0)) {
      return { ok: false, message: 'B 站请求处于风控暂停期，请稍后再试。' }
    }
    const stamp = formatZonedIso(engine.nowMs(), currentSettings.timezone).replace('T', ' ').slice(0, 19)
    const msg = `【${currentSettings.whale_name}】B站私信通道测试成功（${stamp}），后续值得分享给${currentSettings.owner_name}的视频会发到这里。`
    try {
      const res = await trackTask(
        client.sendDm(ownerMid, msg, {
          requireMutualFollow: currentSettings.require_mutual_follow,
          signal: rootAbort.signal,
        }),
      )
      return {
        ok: true,
        msgKey: res.msgKey,
        message: `✓ 测试私信已发送至用户 B 站 UID ${ownerMid}（回执 msg_key=${res.msgKey}）`,
      }
    } catch (err) {
      if (err instanceof RiskControlError) {
        store.data.pause_until = engine.nowSec() + currentSettings.risk_pause_minutes * 60
        store.save()
      }
      return {
        ok: false,
        message: `✗ 测试私信失败：${err?.message || '未知错误'}`,
      }
    }
  }

  async function sendTestBridge() {
    if (closed) return { ok: false, message: '养鱼插件尚未就绪。' }
    if (!currentSettings.astrbot_base_url) {
      return { ok: false, message: '请先在设置页填写本机 AstrBot 桥接地址（默认 http://127.0.0.1:8179）。' }
    }
    if (!currentSettings.astrbotToken()) {
      return { ok: false, message: '请先在设置页填写 AstrBot 桥接鉴权 Token（astrbot_token）并保存。' }
    }
    let greeting = `我是${currentSettings.whale_name}，过来跟${currentSettings.bot_name}打声招呼，测试后台桥接通道是否畅通。`
    try {
      const rawHello = await trackTask(
        generateFn(
          `你要通过本机后台通道向「${currentSettings.bot_name}」打一句简短招呼，确认桥接通道连通。自然简短（50字以内），不要带引号或多余解释，直接输出那句话。`,
          '你是自主浏览 B 站的伴侣助手，只输出打招呼的一句话纯文本。',
          { signal: rootAbort.signal },
        ),
      )
      const cleaned = cleanText(rawHello, 120)
      if (cleaned.length >= 4) greeting = cleaned
    } catch {}

    try {
      const res = await trackTask(
        astrbot.test({
          whaleName: currentSettings.whale_name,
          botName: currentSettings.bot_name,
          greeting,
          askReply: true,
          signal: rootAbort.signal,
        }),
      )
      const finalGreeting = res.greeting || greeting
      const transcript = [{ speaker: currentSettings.whale_name, text: finalGreeting }]
      if (res.reply) {
        transcript.push({ speaker: currentSettings.bot_name, text: res.reply })
      }
      store.appendBridgeInteraction({
        at: formatZonedIso(engine.nowMs(), currentSettings.timezone),
        kind: 'test',
        session_id: `test-${Math.trunc(engine.nowSec())}`,
        bvid: '',
        title: '后台连通测试招呼',
        turns: res.reply ? 1 : 0,
        finish_reason: 'test_ping',
        highlight: '后台通道连通测试招呼',
        forwarded_to_qq: false,
        transcript,
      })

      const lines = [
        `✓ 已连通本机 AstrBot AstrBot 角色桥接服务（人设：${res.persona_id || '默认'}，长期记忆：${res.livingmemory_ready ? 'LivingMemory 已就绪' : '本地记录模式'}，QQ转分享绑定：${res.owner_bound ? '已就绪' : '未绑定'}）`,
        `${currentSettings.whale_name}：「${finalGreeting}」`,
      ]
      if (res.reply) {
        lines.push(`${currentSettings.bot_name}：「${res.reply}」`)
      }
      return { ok: true, message: lines.join('\n') }
    } catch (err) {
      return {
        ok: false,
        message: `✗ 连接AstrBot 角色 桥接失败：${err?.message || '未知错误'}`,
      }
    }
  }

  async function runDiagnostics() {
    const cfg = currentSettings
    const items = []
    const cred = cfg.credentialSummary()

    // 1. Bilibili login
    if (!cred.configured) {
      items.push({
        name: 'B站登录态',
        ok: !cfg.require_login,
        detail: '尚未填写 Cookie（可在设置页扫码或稍后填写，与 AstrBot 插件账号互不影响）',
      })
    } else {
      try {
        const st = await client.loginStatus({ signal: rootAbort.signal })
        if (st.logged_in) {
          store.data.self_mid = String(st.mid)
          store.data.self_name = String(st.name)
          store.save()
        }
        items.push({
          name: 'B站登录态',
          ok: Boolean(st.logged_in),
          detail: st.logged_in ? `已登录：${st.name}（UID ${st.mid}）` : '未登录或 Cookie 已过期',
        })
      } catch (e) {
        items.push({ name: 'B站登录态', ok: false, detail: e?.message || '检查失败' })
      }
    }

    // 2. Bilibili DM owner Bili DM channel
    if (cfg.bili_dm_enabled) {
      items.push({
        name: '用户私信 CSRF (bili_jct)',
        ok: cred.validBiliJctFormat,
        detail: cred.validBiliJctFormat ? '32 位 bili_jct 格式有效' : '尚未配置有效的 32 位 bili_jct',
      })
      const ownerMid = engine.ownerMid
      if (!ownerMid) {
        items.push({ name: '用户 B站 UID', ok: false, detail: '未填写 owner_mid（若仅发给 AstrBot 可关闭用户私信开关）' })
      } else if (store.data.self_mid && ownerMid === store.data.self_mid) {
        items.push({ name: '用户 B站 UID', ok: false, detail: '与当前登录养鱼账号相同，不能给自己发私信' })
      } else if (cred.configured) {
        try {
          const rel = await client.relationStatus(ownerMid, { signal: rootAbort.signal })
          items.push({
            name: '用户互关状态',
            ok: !rel.blocked && (!cfg.require_mutual_follow || rel.mutual),
            detail: rel.blocked
              ? '存在拉黑关系'
              : rel.mutual
                ? `UID ${ownerMid} 已互相关注 ✓`
                : `UID ${ownerMid} 未互关（attribute=${rel.attribute}，建议互关）`,
          })
        } catch (e) {
          items.push({ name: '用户互关状态', ok: false, detail: `UID ${ownerMid}（查询未完成：${e?.message || '错误'}）` })
        }
      } else {
        items.push({ name: '用户 B站 UID', ok: true, detail: `已填 UID ${ownerMid}（待登录 Cookie 后校验互关）` })
      }
    } else {
      items.push({ name: '用户 B站私信通道', ok: true, detail: '已在设置中关闭' })
    }

    // 3. AstrBot Bridge (AstrBot Bridge) channel
    if (cfg.astrbot_enabled) {
      if (!cred.hasAstrbotToken) {
        items.push({ name: 'AstrBot 桥接通道', ok: false, detail: '已开启但尚未填写 astrbot_token' })
      } else {
        try {
          const h = await astrbot.health({ signal: rootAbort.signal })
          items.push({
            name: 'AstrBot 桥接通道',
            ok: Boolean(h.ok && h.ready),
            detail: `${cfg.astrbot_base_url} 在线 · 人设=${h.persona_id || '默认'} · LivingMemory=${h.livingmemory_ready ? '就绪' : '降级'} · 今日QQ转分享 ${h.forwards_today}/${h.forward_daily_limit}`,
          })
        } catch (e) {
          items.push({ name: 'AstrBot 桥接通道', ok: false, detail: e?.message || '无法连接' })
        }
      }
    } else {
      items.push({ name: 'AstrBot 桥接通道', ok: true, detail: '当前未开启（可在设置页随时打开）' })
    }

    // 4. Media tools, Vision & STT
    if (cfg.media_enabled) {
      const whisperBin = ''
      for (const [label, configured, fallback] of [
        ['FFmpeg', cfg.ffmpeg_path, cfg.ffmpeg_path === 'ffmpeg' && whisperBin ? path.join(whisperBin, 'ffmpeg.exe') : ''],
        ['FFprobe', cfg.ffprobe_path, cfg.ffprobe_path === 'ffprobe' && whisperBin ? path.join(whisperBin, 'ffprobe.exe') : ''],
      ]) {
        try {
          const resolved = resolveExecutable(configured, fallback ? [fallback] : [])
          items.push({ name: label, ok: true, detail: path.basename(resolved) + ' 可用' })
        } catch (e) {
          items.push({ name: label, ok: false, detail: e.message })
        }
      }

      try {
        const { llm, provider, model } = resolveModelRoute(
          ctx,
          cfg.vision_provider || cfg.provider,
          cfg.vision_model || cfg.model,
        )
        let supportsImage = true
        if (typeof llm.resolveModelInfo === 'function') {
          const info = await llm.resolveModelInfo(provider, model, rootAbort.signal)
          if (Array.isArray(info?.inputModalities)) {
            supportsImage = info.inputModalities.includes('image')
          }
        }
        items.push({
          name: 'DSH 视觉与日记模型',
          ok: supportsImage,
          detail: supportsImage
            ? `${provider}/${model}（支持图片输入）`
            : `${provider}/${model}（不支持图片输入，请改用如 deepseek-flash）`,
        })
      } catch (e) {
        items.push({ name: 'DSH 视觉与日记模型', ok: false, detail: e.message })
      }

      try {
        const base = cfg.stt_base_url.replace(/\/+$/, '')
        const token = resolveSttToken(cfg)
        const headers = token ? { Authorization: `Bearer ${token}` } : {}
        const fetcher = options.fetch || globalThis.fetch
        const r = await fetcher(`${base}/models`, {
          headers,
          signal: AbortSignal.timeout(8000),
        })
        items.push({
          name: '语音转写服务 (STT)',
          ok: r.ok,
          detail: r.ok
            ? `${base} 连接正常（模型 ${cfg.stt_model}）`
            : `${base} 返回 HTTP ${r.status}`,
        })
        await r.body?.cancel?.().catch(() => {})
      } catch {
        items.push({
          name: '语音转写服务 (STT)',
          ok: false,
          detail: `${cfg.stt_base_url} 无法连接（请确认本地 Whisper 服务已启动或检查地址）`,
        })
      }
    }

    return {
      ok: items.every(i => i.ok),
      items,
    }
  }

  function updateInterest(action, rawTopic) {
    const topic = cleanText(redact(rawTopic), 80)
    if (!topic) {
      return `用法：/biliwhale ${action} <主题>，例如 /biliwhale ${action} 太空探索`
    }
    const isLike = action === '喜欢' || action === 'like'
    const key = isLike ? 'likes' : 'dislikes'
    const opposite = isLike ? 'dislikes' : 'likes'
    const existing = store.data[key] || []
    const matches = value => value.toLowerCase() === topic.toLowerCase()
    store.data[key] = [...existing.filter(v => !matches(v)).slice(-29), topic]
    store.data[opposite] = (store.data[opposite] || []).filter(v => !matches(v))
    store.save()
    return `记住了：${isLike ? '喜欢' : '不喜欢'}「${topic}」。兴趣会结合今后的浏览继续变化。`
  }

  function helpText() {
    return [
      'B站养鱼（双通道：B站私信 + AstrBot 后台桥接版）指令说明：',
      '  /biliwhale 状态                 —— 查看双通道状态、作息计划、今日分享/追聊额度与兴趣',
      '  /biliwhale 绑定 <B站UID> [称呼] —— 设置用户 B 站私信接收 UID',
      '  /biliwhale 开 / 关              —— 开启或关闭按作息自主浏览',
      '  /biliwhale 刷 [关键词]          —— 立即主动浏览并分析一轮',
      '  /biliwhale 后台刷 [关键词]      —— 后台异步浏览分析（不阻塞当前操作）',
      '  /biliwhale 登录状态             —— 检查 B 站登录态与用户互关状态',
      '  /biliwhale 测试私信             —— 向用户 B 站 UID 发送测试私信',
      '  /biliwhale 测试桥接             —— 测试连接本机 AstrBot AstrBot 角色 并打招呼',
      '  /biliwhale 体检                 —— 检查 B站、AstrBot桥接、FFmpeg、视觉与 STT 服务',
      '  /biliwhale 日记                 —— 查看最近三篇公开日记（含与AstrBot 角色互动亮点）',
      '  /biliwhale 重建日记             —— 从已有记录重建公私 Markdown 月度归档',
      '  /biliwhale 私信记录 [条数]      —— 在B站伴侣专属工作区查看近期用户私信',
      '  /biliwhale 互动记录             —— 查看B站伴侣与AstrBot 角色 最近的后台聊天详情',
      '  /biliwhale 私密日记             —— 在B站伴侣专属工作区查看私密日记',
      '  /biliwhale 喜欢 / 不喜欢 <主题> —— 调整偏好主题',
      '（别名：/whale；全部双通道画像、路由模式、桥接阈值与 Cookie 均可在 DSH「设置 → B站养鱼」配置）',
    ].join('\n')
  }

  async function handleCommand(rawInput = '', isCompanion = () => false) {
    const trimmed = String(rawInput ?? '').trim()
    const spaceIdx = trimmed.search(/\s/)
    const action = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase() || '帮助'
    const value = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim()

    if (action === '状态' || action === 'status') {
      return { kind: 'success', text: formatStatusText() }
    }
    if (action === '日记' || action === 'diary') {
      return { kind: 'success', text: formatDiaryText({ includePrivate: false }) }
    }
    if (action === '重建日记' || action === 'rebuild-diary') {
      try {
        const months = store.rebuildDiary()
        return { kind: 'success', text: `日记归档重建完成，共处理 ${months} 个月。` }
      } catch (error) {
        logWarn(`diary archive rebuild failed: ${safeErrorType(error?.name)}`)
        return { kind: 'error', text: '日记归档重建失败，请查看插件运行日志。' }
      }
    }
    if (action === '互动记录' || action === 'interactions' || action === 'bridge-log') {
      return { kind: 'success', text: formatBridgeInteractionsText(5) }
    }
    if (action === '私密日记' || action === 'private-diary' || action === 'private') {
      if (!await isCompanion()) return { kind: 'error', text: '请在B站伴侣专属工作区查看私密日记。' }
      return { kind: 'success', text: formatDiaryText({ includePrivate: true }) }
    }
    if (action === '私信记录' || action === 'dm-history') {
      if (!await isCompanion()) return { kind: 'error', text: '请在B站伴侣专属工作区查看私信记录。' }
      return { kind: 'success', text: formatDmHistoryText(value ? Number(value) : undefined) }
    }
    if (action === '刷' || action === 'browse') {
      return { kind: 'success', text: await browseOnce(value) }
    }
    if (action === '后台刷' || action === 'bg') {
      const r = startBackgroundBrowse(value)
      return { kind: r.started ? 'success' : 'error', text: r.message }
    }
    if (action === '登录状态' || action === 'login') {
      return { kind: 'success', text: await checkLoginAndRelation() }
    }
    if (action === '测试私信' || action === 'test-dm') {
      const r = await sendTestDm()
      return { kind: r.ok ? 'success' : 'error', text: r.message }
    }
    if (action === '测试桥接' || action === 'test-bridge') {
      const r = await sendTestBridge()
      return { kind: r.ok ? 'success' : 'error', text: r.message }
    }
    if (action === '体检' || action === 'deps') {
      const d = await runDiagnostics()
      const text = d.items
        .map(it => `${it.ok ? '✓' : '✗'} ${it.name}：${it.detail}`)
        .join('\n')
      return { kind: d.ok ? 'success' : 'error', text }
    }
    if (action === '绑定' || action === 'bind') {
      const parts = value.split(/\s+/).filter(Boolean)
      const mid = parts[0] || ''
      const name = parts.slice(1).join(' ') || currentSettings.owner_name || '用户'
      if (!/^[1-9]\d{0,19}$/.test(mid)) {
        return { kind: 'error', text: '用法：/biliwhale 绑定 <用户B站数字UID> [称呼]' }
      }
      updateConfig({ owner_mid: mid, owner_name: name })
      return {
        kind: 'success',
        text: `已绑定接收私信的用户 B 站账号：${name}（UID: ${mid}）。\n可使用 /biliwhale 测试私信 验证连通性，或在「设置 → B站养鱼」配置AstrBot 桥接通道。`,
      }
    }
    if (action === '开' || action === 'on' || action === '关' || action === 'off') {
      const enable = action === '开' || action === 'on'
      updateConfig({ enabled: enable })
      return {
        kind: 'success',
        text: enable
          ? '已开启自主作息；会按时间窗口随机安排浏览或休息，并按双通道画像自主定向分享。'
          : '已关闭自主浏览；仍可用 /biliwhale 刷 手动浏览。',
      }
    }
    if (action === '喜欢' || action === 'like' || action === '不喜欢' || action === 'dislike') {
      return { kind: 'success', text: updateInterest(action, value) }
    }
    return { kind: 'success', text: helpText() }
  }

  async function saveQrCredentials(creds) {
    const tempClient = new BilibiliClient({
      cookie: `SESSDATA=${creds.sessdata.replace(/,/g, '%2C')}; bili_jct=${creds.bili_jct}${creds.buvid3 ? '; buvid3=' + creds.buvid3 : ''}`,
      biliJct: creds.bili_jct,
      buvid3: creds.buvid3,
      fetch: options.fetch || null,
      dataDir,
    })
    const st = await tempClient.loginStatus({ signal: rootAbort.signal })
    if (!st.logged_in || !st.mid) {
      throw new QrAuthError('扫码登录校验未通过，原凭据已保留')
    }
    updateConfig({}, {
      replaceBiliAuth: true,
      cookie: '',
      sessdata: creds.sessdata,
      bili_jct: creds.bili_jct,
      buvid3: creds.buvid3 || '',
    })
    store.data.login_ok = true
    store.data.self_mid = String(st.mid)
    store.data.self_name = String(st.name)
    store.save()
    return { mid: String(st.mid), name: String(st.name) }
  }

  const qrAuth = new QrAuth({
    save: saveQrCredentials,
    fetch: options.fetch || globalThis.fetch,
  })

  async function dispose() {
    closed = true
    qrAuth.dispose()
    rootAbort.abort(new Error('plugin disposed'))
    await Promise.allSettled([...browseTasks, dmTask])
    await client.close()
  }

  return {
    dataDir,
    store,
    client,
    astrbot,
    engine,
    qrAuth,
    get settings() {
      return currentSettings
    },
    updateConfig,
    browseOnce,
    startBackgroundBrowse,
    formatDiaryText,
    formatBridgeInteractionsText,
    formatDmHistoryText,
    inCompanionWorkspace,
    pollDmIfDue,
    redactPayload,
    statusSnapshot,
    formatStatusText,
    checkLoginAndRelation,
    sendTestDm,
    sendTestBridge,
    runDiagnostics,
    handleCommand,
    updateInterest,
    dispose,
  }
}

export default {
  name: 'dsh-plugin-bili-whale',
  apply(ctx, pluginConfig = {}) {
    const controller = createWhaleController(ctx, {
      dataDir: pluginConfig?.dataDir,
    })

    // Independent timers keep DM polling clear of the browsing and bridge locks.
    ctx.effect(() => {
      const onError = label => () => {
        try { ctx.logger?.warn?.(`[bili-whale] ${label} failed`) } catch {}
      }
      const browseTimer = setInterval(() => {
        controller.engine.tick().catch(onError('scheduler tick'))
      }, 60_000)
      const dmTimer = setInterval(() => {
        controller.pollDmIfDue()?.catch(onError('DM poll'))
      }, 1000)
      return () => {
        clearInterval(browseTimer)
        clearInterval(dmTimer)
        void controller.dispose()
      }
    }, 'bili-whale: scheduler')

    // 2. Interactive slash commands (/biliwhale and /whale)
    try {
      ctx.inject(['commands', 'workingDirectory'], (sub) => {
        for (const cmdName of ['biliwhale', 'whale']) {
          sub.commands.register({
            name: cmdName,
            description: '管理 B 站养鱼的双主人通道、私信、日记与作息',
            input: { hint: '[状态|绑定 <UID>|开|关|刷 [关键词]|测试私信|测试桥接|日记|重建日记|互动记录|私信记录|私密日记|喜欢 <主题>]' },
            recordInput: true,
            async handler(invocation) {
              const result = await controller.handleCommand(invocation.rawInput,
                () => controller.inCompanionWorkspace(sub.workingDirectory, invocation))
              return controller.redactPayload(result)
            },
          })
        }
      })
    } catch {}

    // 3. Agent LLM tools
    try {
      ctx.inject(['tools', 'workingDirectory'], (sub) => {
        sub.tools.register({
          name: 'bili_whale_browse',
          description: '主人明确要求B站伴侣去刷 B 站或搜索某类视频时调用。后台完成全时间轴抽帧与音频转写后，按双通道画像定向通过 B 站私信发给用户和/或在后台与AstrBot 角色 分享交流。',
          parameters: {
            keyword: {
              type: 'string',
              description: '可选搜索关键词；留空或传空字符串表示按自主兴趣浏览',
            },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
          },
          async execute(args) {
            const keyword = typeof args?.keyword === 'string' ? args.keyword : ''
            return controller.redactPayload(controller.startBackgroundBrowse(keyword).message)
          },
        })

        sub.tools.register({
          name: 'bili_whale_diary',
          description: '查看B站伴侣最近可分享的公开浏览日记及与AstrBot 角色 的互动摘要。绝不返回私密日记。',
          parameters: {},
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
          },
          async execute() {
            return controller.formatDiaryText({ includePrivate: false })
          },
        })

        sub.tools.register({
          name: 'bili_whale_bridge_interactions',
          description: '查看B站伴侣与AstrBot 角色 最近的后台视频分享和聊天记录摘要（不含B站伴侣私密日记）。',
          parameters: {},
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
          },
          async execute() {
            return controller.formatBridgeInteractionsText(5)
          },
        })

        sub.tools.register({
          name: 'bili_whale_status',
          description: '查看 B 站养鱼插件当前作息状态、双主人分享通道状态、今日分享与追聊额度及兴趣列表。',
          parameters: {},
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
          },
          async execute() {
            return controller.formatStatusText()
          },
        })

        sub.tools.register({
          name: 'bili_whale_dm_history',
          description: '在B站伴侣专属工作区按需查看最近与用户在 B 站的私信对话。仅返回当前绑定账号的记录。',
          parameters: {
            limit: { type: 'integer', enum: [1, 2, 3, 4, 5, 6, 7, 8], description: '条数，默认 5 条，最多 8 条' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
          },
          async execute(args, execution) {
            if (!await controller.inCompanionWorkspace(sub.workingDirectory, execution)) {
              return '请在B站伴侣专属工作区查看私信记录。'
            }
            return controller.formatDmHistoryText(args?.limit)
          },
        })

        sub.tools.register({
          name: 'bili_whale_update_taste',
          description: '在B站伴侣专属工作区，把用户明确提到想看或不想看的 B 站题材同步给后台浏览。',
          parameters: {
            action: { type: 'string', enum: ['like', 'dislike'], required: true, description: 'like 为喜欢，dislike 为不喜欢' },
            topic: { type: 'string', required: true, description: '视频题材或主题，最多 80 字' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
          },
          async execute(args, execution) {
            if (!await controller.inCompanionWorkspace(sub.workingDirectory, execution)) {
              return '请在B站伴侣专属工作区同步浏览口味。'
            }
            if (!['like', 'dislike'].includes(args?.action) || typeof args?.topic !== 'string' || !args.topic.trim()) {
              return '需要填入题材及 like 或 dislike。'
            }
            return controller.updateInterest(args.action, args.topic)
          },
        })
      })
    } catch {}

    // 4. Trusted Web Settings routes (/dsh-bili-whale/api/*)
    try {
      ctx.inject(['webServer', 'connection'], (sub) => {
        const isTrusted = (req) => {
          if (isLoopbackHost(req)) return true
          try {
            return sub.connection?.isTrusted?.(req) === true
          } catch {
            return false
          }
        }

        const gate = (req, res) => {
          if (!isTrusted(req)) {
            sendJson(res, 403, { ok: false, error: '不受信任的访问来源' })
            return true
          }
          try {
            if (typeof sub.connection?.requestRejection !== 'function') {
              sendJson(res, 503, { ok: false, error: '信任栅栏不可用（fail-closed）' })
              return true
            }
            const code = sub.connection.requestRejection(req)
            if (code === undefined || code === null || code === false) return false
            res.statusCode = typeof code === 'number' ? code : 403
            res.end()
            return true
          } catch {
            sendJson(res, 503, { ok: false, error: '信任栅栏异常（fail-closed）' })
            return true
          }
        }

        const disposers = []
        const registerRoute = (pathname, handler) => {
          disposers.push(
            sub.webServer.register({
              kind: 'exact',
              path: pathname,
              handler: async (req, res) => {
                if (gate(req, res)) return
                const reply = (code, payload) => sendJson(res, code, controller.redactPayload(payload))
                try {
                  await handler(req, reply)
                } catch (err) {
                  reply(400, { ok: false, error: String(err?.message || '操作失败') })
                }
              },
            }),
          )
        }

        registerRoute('/dsh-bili-whale/api/settings', async (req, reply) => {
          if (req.method === 'GET') {
            reply(200, {
              ok: true,
              settings: controller.settings.toPublicObject(),
              defaults: DEFAULT_SETTINGS,
              status: controller.statusSnapshot(),
              dataDir: controller.dataDir,
            })
            return
          }
          if (req.method !== 'POST') {
            reply(405, { ok: false, error: 'Method Not Allowed' })
            return
          }
          const body = await readJsonBody(req)
          const nextSettings = controller.updateConfig(
            body.settings || body.config || {},
            body.secrets || {},
            { clearCredentials: body.clearCredentials === true },
          )
          reply(200, {
            ok: true,
            settings: nextSettings.toPublicObject(),
            status: controller.statusSnapshot(),
          })
        })

        registerRoute('/dsh-bili-whale/api/status', async (req, reply) => {
          if (req.method !== 'GET') {
            reply(405, { ok: false })
            return
          }
          reply(200, {
            ok: true,
            status: controller.statusSnapshot(),
            text: controller.formatStatusText(),
          })
        })

        registerRoute('/dsh-bili-whale/api/action', async (req, reply) => {
          if (req.method !== 'POST') {
            reply(405, { ok: false })
            return
          }
          const body = await readJsonBody(req)
          const act = String(body.action || '')
          if (act === 'login-status') {
            const text = await controller.checkLoginAndRelation()
            reply(200, { ok: true, text, status: controller.statusSnapshot() })
          } else if (act === 'test-dm') {
            const r = await controller.sendTestDm()
            reply(200, { ok: r.ok, text: r.message, status: controller.statusSnapshot() })
          } else if (act === 'test-bridge') {
            const r = await controller.sendTestBridge()
            reply(200, { ok: r.ok, text: r.message, status: controller.statusSnapshot() })
          } else if (act === 'browse') {
            const r = controller.startBackgroundBrowse(String(body.keyword || ''))
            reply(200, { ok: r.started, text: r.message, status: controller.statusSnapshot() })
          } else if (act === 'toggle') {
            const enabled = Boolean(body.enabled)
            controller.updateConfig({ enabled })
            reply(200, {
              ok: true,
              text: enabled ? '已开启自主作息浏览' : '已关闭自主作息浏览',
              status: controller.statusSnapshot(),
            })
          } else if (act === 'diary') {
            const text = controller.formatDiaryText()
            reply(200, { ok: true, text })
          } else if (act === 'interactions') {
            const text = controller.formatBridgeInteractionsText(8)
            reply(200, { ok: true, text })
          } else if (act === 'deps') {
            const d = await controller.runDiagnostics()
            const text = d.items.map(i => `${i.ok ? '✓' : '✗'} ${i.name}：${i.detail}`).join('\n')
            reply(200, { ok: true, allOk: d.ok, items: d.items, text, status: controller.statusSnapshot() })
          } else {
            reply(400, { ok: false, error: '未知操作：' + act })
          }
        })

        for (const qrOp of ['start', 'poll', 'cancel']) {
          registerRoute(`/dsh-bili-whale/api/auth/qr/${qrOp}`, async (req, reply) => {
            if (req.method !== 'POST') {
              reply(405, { ok: false })
              return
            }
            try {
              const body = await readJsonBody(req)
              const result = qrOp === 'start'
                ? await controller.qrAuth.start()
                : qrOp === 'poll'
                  ? await controller.qrAuth.poll(String(body.id || ''))
                  : controller.qrAuth.cancel(String(body.id || ''))
              reply(200, { ok: true, ...result, statusSnapshot: controller.statusSnapshot() })
            } catch (err) {
              reply(err instanceof QrAuthError ? 400 : 503, {
                ok: false,
                error: err instanceof QrAuthError ? err.message : '扫码操作失败，请重试',
              })
            }
          })
        }

        sub.effect(() => () => {
          for (const d of disposers) {
            try { d() } catch {}
          }
        }, 'bili-whale: web routes')
      })
    } catch {}
  },
}
