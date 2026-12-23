import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { formatZonedIso } from './state.js'

const MAX_MEMORY_BYTES = 4096
const MAX_MEMORY_CHARS = 4000
const MAX_MEMORY_LINES = 120
const NO_FOLLOW = constants.O_NOFOLLOW || 0
const CONTROL_CHARS = /[\p{Cc}\p{Cf}]/gu

export function companionWorkspaceDir(settings, dataDir) {
  const configured = settings?.companion_workspace_dir?.trim()
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return configured ? path.resolve(configured) : path.resolve(dataDir || path.join(dshHome, 'bili-whale-dm'), 'companion')
}

export async function readCompanionMemory(settings, dataDir) {
  const filename = path.join(companionWorkspaceDir(settings, dataDir), 'MEMORY.md')
  let file
  try {
    // Avoid following a linked card into credentials or either diary ledger.
    const metadata = await lstat(filename)
    if (!metadata.isFile() || metadata.nlink !== 1) return ''
    file = await open(filename, constants.O_RDONLY | NO_FOLLOW)
    const bytes = Buffer.alloc(MAX_MEMORY_BYTES)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    // UTF-8 streaming decode drops an incomplete final character at the byte cap.
    const text = new TextDecoder().decode(bytes.subarray(0, bytesRead), { stream: true })
    return text.replace(/\r\n?/g, '\n')
      .replace(CONTROL_CHARS, char => char === '\n' || char === '\t' ? char : '')
      .split('\n').slice(0, MAX_MEMORY_LINES).join('\n')
      .slice(0, MAX_MEMORY_CHARS).replace(/[\uD800-\uDBFF]$/u, '').trim()
  } catch {
    return ''
  } finally {
    await file?.close().catch(() => {})
  }
}

export async function appendDmDiary(settings, { summary, at = Date.now() }, dataDir) {
  const text = typeof summary === 'string'
    ? [...summary.slice(0, 1000).replace(/\s+/gu, ' ').replace(CONTROL_CHARS, '').trim()].slice(0, 180).join('')
    : ''
  if (!text) return false

  const timestamp = formatZonedIso(at, settings?.timezone || 'Asia/Shanghai')
  const diary = path.join(companionWorkspaceDir(settings, dataDir), 'diary')
  await mkdir(diary, { recursive: true, mode: 0o700 })
  if (!(await lstat(diary)).isDirectory()) throw new Error('工作区日记目录不是实体目录')

  const filename = path.join(diary, `${timestamp.slice(0, 7)}.md`)
  const metadata = await lstat(filename).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (metadata && (!metadata.isFile() || metadata.nlink !== 1)) throw new Error('工作区日记不是独立的普通文件')
  const file = await open(filename, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | NO_FOLLOW, 0o600)
  try {
    // Store one brief recap as data and escape Markdown links, HTML, and role markers.
    const escaped = text.replace(/[\\`*_\[\]<>]/g, '\\$&')
    await file.writeFile(`\n\n### ${timestamp.slice(0, 10)} ${timestamp.slice(11, 16)} · B 站私信\n\n${escaped}\n`, 'utf8')
  } finally {
    await file.close()
  }
  return true
}
