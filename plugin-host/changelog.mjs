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
import { readDocFile } from './docFile.mjs'

const CHANGELOG_FILE = 'CHANGELOG.md'

/**
 * 插件包内 CHANGELOG.md 中某版本的发布日期（YYYY-MM-DD）。
 * 安装 / 更新时调用；文件缺失、解析失败或没有该版本都返回 null。
 */
export async function localVersionPublishedAt(dirPath, version) {
    if (!dirPath) return null
    try {
        const text = await readFile(join(dirPath, CHANGELOG_FILE), 'utf8')
        const entry = parseChangelog(text).find((e) => e.version === String(version ?? ''))
        return entry?.date ?? null
    } catch {
        return null
    }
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
        text = await readDocFile(base, CHANGELOG_FILE, { label: '更新日志' })
    } catch (err) {
        return { status: 'unavailable', entries: [], reason: String(err?.message ?? err).slice(0, 200) }
    }
    if (text === null) return { status: 'empty', entries: [] }

    const entries = parseChangelog(text)
    return entries.length > 0 ? { status: 'ok', entries } : { status: 'empty', entries: [] }
}
