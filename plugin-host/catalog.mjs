/**
 * 插件索引。
 *
 * 源地址可用环境变量 LEAFY_PLUGIN_CATALOG 覆盖：
 *   - http(s) 地址：按远端处理；
 *   - 本地目录（开发期）：读该目录下的 plugins.json；
 *   - 本地 .json 文件：直接读；
 *   - off：关闭索引源（用于测试）。
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 索引在仓库里的位置（leafy-plugin 仓库须为 public）。 */
const CATALOG_URL = 'https://raw.githubusercontent.com/jzhcl/leafy-plugin/main/plugins.json'

const FETCH_TIMEOUT = 6_000
const META_TIMEOUT = 10_000
const MAX_BYTES = 1 << 20
const MAX_META_BYTES = 64 * 1024
const ID_RE = /^[a-z0-9][a-z0-9-]*$/

const str = (v) => (typeof v === 'string' ? v.trim() : '')

/**
 * 访问地址：主页地址（拼 /plugin.json 拿版本与图标），或压缩包下载地址。
 * 下载地址限 https；主页地址另允许本地绝对路径（开发期）。
 */
function uri(value, { download = false } = {}) {
    const url = str(value)
    if (!url) return ''
    if (!download && (/^[A-Za-z]:[\\/]/.test(url) || url.startsWith('\\') || url.startsWith('/'))) return url
    try {
        const parsed = new URL(url)
        if (download) return parsed.protocol === 'https:' ? url : ''
        return ['https:', 'http:', 'file:'].includes(parsed.protocol) ? url : ''
    } catch {
        return ''
    }
}

/** 图标：完整 http(s) 地址原样用；相对路径拼到主页地址下；都没有返回 null。 */
function resolveIcon(homeUrl, icon) {
    const value = str(icon)
    if (!value) return null
    if (/^https?:\/\//i.test(value)) return value
    const base = str(homeUrl).replace(/\/+$/, '')
    if (!base) return null
    return `${base}/${value.replace(/^\.?\//, '')}`
}

/** 索引原文 → 基础条目；任何一项不合法就整条剔除，全部剔除则抛错（视作没拉到）。 */
export function parseCatalog(raw) {
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw
    const list = Array.isArray(data?.plugins) ? data.plugins : []
    const plugins = []
    const seen = new Set()

    for (const p of list) {
        const id = str(p?.id)
        const description = str(p?.description)
        const homeUrl = uri(p?.home_url)
        const downloadUrl = uri(p?.download_url, { download: true })
        if (!ID_RE.test(id) || !description || !homeUrl || !downloadUrl || seen.has(id)) continue
        seen.add(id)
        plugins.push({
            id,
            name: str(p?.name) || id,
            description,
            home_url: homeUrl,
            download_url: downloadUrl,
            // 以下三项由 fetchPluginMeta 补齐；缺失时保持 null，不影响索引可用
            version: null,
            icon: null,
            author: null,
        })
    }

    if (plugins.length === 0) throw new Error('索引里没有可用插件')
    return { version: Number(data?.version) || 1, plugins }
}

/** 一条插件能被哪些名字指代（全部小写）：id、显示名。 */
function callNames(entry) {
    return [entry.id, entry.name].map((n) => n.toLowerCase())
}

/** 名字解析：name 指向唯一插件时返回该条目；指向多个或一个都没有时抛错并列出候选。 */
export function resolvePlugin(catalog, name) {
    const key = str(name).toLowerCase()
    const found = catalog.plugins.filter((p) => callNames(p).includes(key))

    if (found.length === 1) return found[0]
    if (found.length > 1) {
        throw new Error(`「${name}」指向多个插件：${found.map((p) => p.id).join('、')}，请写明 id`)
    }
    throw new Error(`没有叫「${name}」的插件。已知插件：${catalog.plugins.map((p) => p.id).join('、')}`)
}

/** 读 src 的原文：远端走 fetch（超时 + 体积上限），本地按目录或 .json 文件读。 */
async function fetchText(src, { timeout = FETCH_TIMEOUT, maxBytes = MAX_BYTES } = {}) {
    if (/^https?:\/\//i.test(src)) {
        const res = await fetch(src, {
            signal: AbortSignal.timeout(timeout),
            headers: { 'User-Agent': 'leafy' },
        })
        if (!res.ok) throw new Error(`请求失败：HTTP ${res.status}`)
        const text = await res.text()
        if (text.length > maxBytes) throw new Error('响应超过大小上限')
        return text
    }
    const path = src.startsWith('file:') ? fileURLToPath(src) : src
    return await readFile(path.toLowerCase().endsWith('.json') ? path : join(path, 'plugins.json'), 'utf8')
}

/**
 * 读单个插件的 plugin.json，取可信的版本、图标与作者。
 * 失败抛错，由调用方决定降级（索引条目保留，version/icon/author 留 null）。
 */
export async function fetchPluginMeta(homeUrl) {
    const base = str(homeUrl).replace(/\/+$/, '')
    if (!base) throw new Error('缺少主页地址')
    const target = /^https?:\/\//i.test(base)
        ? `${base}/plugin.json`
        : join(base.startsWith('file:') ? fileURLToPath(base) : base, 'plugin.json')
    const text = await fetchText(target, { timeout: META_TIMEOUT, maxBytes: MAX_META_BYTES })
    const m = JSON.parse(text)
    return {
        version: str(m?.version) || null,
        icon: resolveIcon(base, m?.icon),
        author: str(m?.author) || null,
        // 版本发布时间暂不接数据源，恒为 null
        publishedAt: null,
    }
}

/** 并发补齐所有条目的 version / icon / author；单个失败只影响该条。 */
async function enrichCatalog(plugins) {
    return Promise.all(plugins.map(async (p) => {
        try {
            const meta = await fetchPluginMeta(p.home_url)
            return { ...p, version: meta.version, icon: meta.icon, author: meta.author }
        } catch {
            return { ...p, version: null, icon: null, author: null }
        }
    }))
}

/** 访问远端，成功返回 fresh 索引；失败抛错 */
export async function readCatalog() {
    const src = process.env.LEAFY_PLUGIN_CATALOG || CATALOG_URL
    if (src === 'off') throw new Error('索引源已关闭（LEAFY_PLUGIN_CATALOG=off）')
    const text = await fetchText(src)
    const { version, plugins } = parseCatalog(text)
    return {
        origin: 'remote',
        version,
        plugins: await enrichCatalog(plugins),
        at: Date.now(),
    }
}

let memory = null

export async function getCatalog(cacheSeconds = 0) {
    const ttl = Number(cacheSeconds) > 0 ? Number(cacheSeconds) * 1000 : 0
    if (memory && ttl > 0 && Date.now() - memory.at < ttl) {
        return { ...memory, origin: 'cache' }
    }
    memory = null // 过期即清理，失败时不可用
    const fresh = await readCatalog()
    if (ttl > 0) memory = { at: fresh.at, version: fresh.version, plugins: fresh.plugins }
    return fresh
}

/** 只读当前内存缓存，供 host:snapshot 补图标 */
export function cachedCatalog() {
    return memory?.plugins ?? []
}

export const catalogEntry = (entry) => ({
    id: entry.id,
    name: entry.name,
    version: entry.version ?? null,
    description: entry.description,
    home_url: entry.home_url,
    icon: entry.icon ?? null,
    author: entry.author ?? null,
})

/** 并发刷新一批插件的元数据，供检查更新使用 */
export async function fetchMetas(targets) {
    return Promise.all(targets.map(async (t) => {
        try {
            return { id: t.id, meta: await fetchPluginMeta(t.homeUrl), error: null }
        } catch (err) {
            return { id: t.id, meta: null, error: String(err?.message ?? err).slice(0, 200) }
        }
    }))
}
