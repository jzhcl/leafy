import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 插件索引（聚合缓存）：索引本身 + 每个插件的 plugin.json 元数据（版本 / 图标）。
 *
 * 为什么版本不写进索引：leafy-plugin 的 plugins.json 由人维护，插件发版时不一定同步，
 * 不可信。所以每次刷新索引后，再逐个读 <home_url>/plugin.json，把可信的版本与图标
 * 落进本地缓存。__list 只读这份缓存，不触发任何外网请求。
 *
 * 三层回退：远端 → 磁盘缓存 → 内嵌快照。缓存带 at（上次刷新时间），
 * 进程重启后据此安排下一次刷新，避免重启即重拉。
 *
 * 源地址可用环境变量 LEAFY_PLUGIN_CATALOG 覆盖：
 *   - http(s) 地址：按远端处理；
 *   - 本地目录（开发期）：读该目录下的 plugins.json；
 *   - 本地 .json 文件：直接读；
 *   - off：只用内嵌快照。
 */

/** 索引在仓库里的位置（leafy-plugin 仓库须为 public）。 */
const CATALOG_URL = 'https://raw.githubusercontent.com/jzhcl/leafy-plugin/main/plugins.json'

/** 内嵌快照：与本模块同目录，随插件进程一起分发，远端与缓存都不可用时的兜底。 */
const SNAPSHOT_FILE = fileURLToPath(new URL('./catalog.snapshot.json', import.meta.url))

/** 索引与插件元数据的刷新间隔：6 小时。 */
export const TTL = 6 * 60 * 60 * 1000
/** 失败重试的退避基数：1 分钟起，按连续失败轮数翻倍。 */
const RETRY_AFTER = 60 * 1000
/** 失败重试的退避上限：封顶 30 分钟（bounded retry：显式上限 + 成功后清零重计）。 */
const RETRY_BACKOFF_MAX = 30 * 60 * 1000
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
            // 以下两项由 fetchPluginMeta 补齐；缺失时保持 null，不影响索引可用
            version: null,
            icon: null,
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
 * 读单个插件的 plugin.json，取可信的版本与图标。
 * 失败抛错，由调用方决定降级（索引条目保留，version/icon 留 null）。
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
    }
}

/** 并发补齐所有条目的 version / icon；单个失败只影响该条。 */
async function enrichCatalog(plugins) {
    return Promise.all(plugins.map(async (p) => {
        try {
            const meta = await fetchPluginMeta(p.home_url)
            return { ...p, version: meta.version, icon: meta.icon }
        } catch {
            return { ...p, version: null, icon: null }
        }
    }))
}

/** 只保留可持久化的稳定字段。 */
const cacheShape = (entry) => ({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    home_url: entry.home_url,
    download_url: entry.download_url,
    version: entry.version ?? null,
    icon: entry.icon ?? null,
})

/** 读磁盘缓存；结构不对（旧格式或损坏）当作没有。 */
async function readCache(cacheFile) {
    if (!cacheFile) return null
    try {
        const raw = JSON.parse(await readFile(cacheFile, 'utf8'))
        // 结构不合法（含没有 at 的旧格式）一律当作没有缓存
        if (!Array.isArray(raw?.plugins) || !Number.isFinite(Number(raw.at))) return null
        return {
            origin: 'cache',
            source: str(raw.source),
            version: Number(raw.version) || 1,
            plugins: raw.plugins.map(cacheShape),
            error: null,
            at: Number(raw.at),
        }
    } catch {
        return null
    }
}

/** 写磁盘缓存（整份覆盖，临时文件 + rename 防止写一半）。 */
async function writeCache(cacheFile, catalog) {
    if (!cacheFile) return
    try {
        await mkdir(dirname(cacheFile), { recursive: true })
        const tmp = `${cacheFile}.${process.pid}.tmp`
        await writeFile(tmp, JSON.stringify({
            at: catalog.at,
            source: catalog.source,
            version: catalog.version,
            plugins: catalog.plugins.map(cacheShape),
        }, null, 2) + '\n', 'utf8')
        await rename(tmp, cacheFile)
    } catch {
        // 缓存写不进去不影响本次结果
    }
}

/** 内存里持有的索引；at 决定何时重新拉取。 */
let held = null

/** 丢掉内存里的索引，下次 readCatalog 重新拉取。 */
export function refreshCatalog() {
    held = null
}

/**
 * 取索引。origin 说明取自哪一层，error 说明为什么不是新鲜的远端索引（origin 为 remote 时为 null）。
 * 远端可用时会补齐每个插件的 version / icon，并写入缓存。
 * @param {{ cacheFile?: string, force?: boolean }} [options]
 */
export async function readCatalog({ cacheFile = '', force = false } = {}) {
    if (held && !force && Date.now() - held.at < TTL) return held

    // 磁盘缓存仍新鲜时直接用，避免重启就重拉
    if (!force) {
        const cached = await readCache(cacheFile)
        if (cached && Date.now() - cached.at < TTL) {
            held = cached
            return held
        }
    }

    const src = process.env.LEAFY_PLUGIN_CATALOG || CATALOG_URL
    let failure = new Error('索引源已关闭（LEAFY_PLUGIN_CATALOG=off）')

    if (src !== 'off') {
        try {
            const text = await fetchText(src)
            const { version, plugins } = parseCatalog(text)
            const enriched = await enrichCatalog(plugins)
            held = {
                origin: 'remote', source: src, version,
                plugins: enriched, error: null, at: Date.now(),
            }
            await writeCache(cacheFile, held)
            return held
        } catch (err) {
            failure = err
        }

        const cached = await readCache(cacheFile)
        if (cached) {
            held = { ...cached, source: cacheFile, error: String(failure?.message ?? failure), at: Date.now() - TTL + RETRY_AFTER }
            return held
        }
    }

    const { version, plugins } = parseCatalog(await readFile(SNAPSHOT_FILE, 'utf8'))
    held = {
        origin: 'builtin', source: SNAPSHOT_FILE, version,
        plugins: await enrichCatalog(plugins),
        error: String(failure?.message ?? failure),
        at: Date.now() - TTL + RETRY_AFTER,
    }
    return held
}

/**
 * 只读缓存，绝不联网：__list 用这个，保证宿主查询不触发插件进程的外网请求。
 * 内存里没有、磁盘上也没有时返回 null（此时可安装列表就是空的，等后台刷新补上）。
 */
export async function peekCatalog(cacheFile) {
    if (held) return held
    return await readCache(cacheFile)
}

/**
 * 立即刷新单个插件的元数据（版本 / 图标），写回内存与磁盘缓存。
 * 供 __checkUpdate 使用：宿主点名某个插件时不必等 6 小时的整批刷新。
 * 不改变整份缓存的 at，避免影响后台刷新节奏。
 */
export async function refreshPluginMeta(cacheFile, pluginId, homeUrl) {
    const meta = await fetchPluginMeta(homeUrl)
    const apply = (list) => list.map((p) => (p.id === pluginId ? { ...p, version: meta.version, icon: meta.icon } : p))

    if (held) held = { ...held, plugins: apply(held.plugins) }
    const cached = await readCache(cacheFile)
    if (cached) {
        await writeCache(cacheFile, { ...cached, plugins: apply(cached.plugins) })
    }
    return meta
}

/**
 * 启动后台刷新：读上次刷新时间，距现在超过 TTL 就尽快跑，否则等到过期再跑。
 * 之后每 TTL 一次。返回停止函数。
 */
export function startCatalogSync({ cacheFile, logger = null, onRemoteRefresh = null }) {
    let timer = null
    let stopped = false
    let first = true
    let lastOrigin = null
    let failStreak = 0 // 连续未拿到远端索引的轮数；拿到 remote 即清零

    const schedule = async () => {
        if (stopped) return
        // 启动时稍等再跑，避免和首次界面查询抢带宽
        if (first) {
            first = false
            await new Promise((r) => {
                const t = setTimeout(r, 3_000)
                t.unref?.()
            })
            if (stopped) return
        }

        /**
         * 下次时间以本次结果的 at 为准，不单独读磁盘缓存：
         * 兜底层不写盘，它的 at（= 1 分钟后可重试）只存在于内存里。
         */
        let result = null
        try {
            result = await readCatalog({ cacheFile })
            if (result.origin !== lastOrigin) {
                lastOrigin = result.origin
                const where = result.origin === 'remote' ? '远端' : result.origin === 'cache' ? '磁盘缓存' : '内置快照'
                logger?.info(`插件索引来源：${where}（${result.plugins.length} 个插件）`)
                if (result.error) logger?.warn(`远端索引不可用：${result.error}`)
            }
        } catch (err) {
            logger?.warn('读取插件索引失败', err)
        }

        // 拿到新鲜远端索引后交给调用方做后续事（自动更新扫描），不阻塞刷新循环
        if (result?.origin === 'remote' && onRemoteRefresh) {
            void Promise.resolve(onRemoteRefresh(result)).catch(() => {})
        }

        const age = result ? Date.now() - result.at : Infinity
        /**
         * 健康 = 拿到远端，或缓存仍新鲜且不带错误（cache 只在 remote 成功时落盘）。
         * 不健康的轮次按连续失败数指数退避（1min → 2min → 4min … 封顶 30min）：
         * 内容性错误（如索引格式不识别）重试也不会成功，不能按固定短间隔整夜打转。
         */
        const healthy = result?.origin === 'remote' || (result?.origin === 'cache' && !result.error && age < TTL)
        failStreak = healthy ? 0 : failStreak + 1
        const wait = healthy ? Math.max(3_000, TTL - age) : Math.min(RETRY_AFTER * 2 ** (failStreak - 1), RETRY_BACKOFF_MAX)
        timer = setTimeout(async () => {
            if (stopped) return
            try {
                const c = await readCatalog({ cacheFile, force: true })
                // 成功后只记一条；兜底层的重试保持静默，由来源日志体现
                if (c.origin === 'remote' && lastOrigin !== 'remote') {
                    lastOrigin = 'remote'
                    logger?.info(`插件索引已刷新：${c.plugins.length} 个插件`)
                }
                if (c.origin === 'remote' && onRemoteRefresh) {
                    void Promise.resolve(onRemoteRefresh(c)).catch(() => {})
                }
            } catch (err) {
                logger?.warn('刷新插件索引失败', err)
            }
            void schedule()
        }, wait)
        timer.unref?.()
    }

    void schedule()
    return () => {
        stopped = true
        if (timer) clearTimeout(timer)
    }
}
