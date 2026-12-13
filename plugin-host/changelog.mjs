/**
 * 插件更新日志：读 <home_url>/CHANGELOG.md，解析成版本块。
 *
 * 规范：
 *
 *   # Changelog
 *
 *   ## [1.2.0] - 2026-12-01
 *   ### 新增
 *   - 支持 xxx
 *   ### 修复
 *   - 修复 yyy
 *
 *   ## [1.1.0] - 2026-11-20
 *   - ...
 *
 * 三态：ok（解析出至少一个版本块）/ empty（文件不存在，或解析不出版本块）/
 * unavailable（网络失败、超时、超出体积上限）。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CHANGELOG_FILE = 'CHANGELOG.md'
const TIMEOUT = 10_000
const MAX_BYTES = 256 * 1024

/** 远端走 fetch，本地（开发期绝对路径 / file:）直接读文件；null 表示「没有这个文件」 */
async function readText(base) {
    if (/^https?:\/\//i.test(base)) {
        const res = await fetch(`${base}/${CHANGELOG_FILE}`, {
            signal: AbortSignal.timeout(TIMEOUT),
            headers: { 'User-Agent': 'leafy' },
        })
        if (res.status === 404) return null
        if (!res.ok) throw new Error(`请求失败：HTTP ${res.status}`)
        const text = await res.text()
        if (text.length > MAX_BYTES) throw new Error('更新日志超过大小上限')
        return text
    }
    const dir = base.startsWith('file:') ? fileURLToPath(base) : base
    let text
    try {
        text = await readFile(join(dir, CHANGELOG_FILE), 'utf8')
    } catch (err) {
        if (err?.code === 'ENOENT') return null
        throw err
    }
    if (text.length > MAX_BYTES) throw new Error('更新日志超过大小上限')
    return text
}

/**
 * 解析更新日志原文 → 版本块（按出现顺序，最新在前是约定，不强制）。
 * @returns {{ version: string, date: string|null, body: string }[]}
 */
export function parseChangelog(text) {
    const entries = []
    let current = null
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const heading = /^##\s+(.+)$/.exec(line)
        if (heading) {
            const title = heading[1].trim()
            const version = /\d+(?:\.\d+)*/.exec(title)?.[0] ?? null
            current = version ? { version, date: /\d{4}-\d{2}-\d{2}/.exec(title)?.[0] ?? null, lines: [] } : null
            if (current) entries.push(current)
            continue
        }
        if (current) current.lines.push(line)
    }
    return entries.map((e) => ({ version: e.version, date: e.date, body: e.lines.join('\n').trim() }))
}

/**
 * 取某插件的更新日志。
 * @returns {Promise<{ status: 'ok'|'empty'|'unavailable', entries: {version,date,body}[], reason?: string }>}
 */
export async function fetchChangelog(homeUrl) {
    const base = String(homeUrl ?? '').trim().replace(/\/+$/, '')
    if (!base) return { status: 'empty', entries: [] }

    let text
    try {
        text = await readText(base)
    } catch (err) {
        return { status: 'unavailable', entries: [], reason: String(err?.message ?? err).slice(0, 200) }
    }
    if (text === null) return { status: 'empty', entries: [] }

    const entries = parseChangelog(text)
    return entries.length > 0 ? { status: 'ok', entries } : { status: 'empty', entries: [] }
}
