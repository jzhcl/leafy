/**
 * 插件文档文件读取：从插件主页目录读 README.md / CHANGELOG.md 之类的纯文本。
 *
 * 远端走 fetch（超时 + 体积上限）；本地绝对路径 / file: 直接读（开发期）。
 * 返回 null 表示「没有这个文件」（远端 404 / 本地 ENOENT），其他失败抛错。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_TIMEOUT = 10_000
const DEFAULT_MAX_BYTES = 256 * 1024

export async function readDocFile(
    homeUrl,
    file,
    { timeout = DEFAULT_TIMEOUT, maxBytes = DEFAULT_MAX_BYTES, label = file } = {},
) {
    const base = String(homeUrl ?? '').trim().replace(/\/+$/, '')
    if (!base) return null

    if (/^https?:\/\//i.test(base)) {
        const res = await fetch(`${base}/${file}`, {
            signal: AbortSignal.timeout(timeout),
            headers: { 'User-Agent': 'leafy' },
        })
        if (res.status === 404) return null
        if (!res.ok) throw new Error(`请求失败：HTTP ${res.status}`)
        const text = await res.text()
        if (text.length > maxBytes) throw new Error(`${label}超过大小上限`)
        return text
    }

    const dir = base.startsWith('file:') ? fileURLToPath(base) : base
    let text
    try {
        text = await readFile(join(dir, file), 'utf8')
    } catch (err) {
        if (err?.code === 'ENOENT') return null
        throw err
    }
    if (text.length > maxBytes) throw new Error(`${label}超过大小上限`)
    return text
}
