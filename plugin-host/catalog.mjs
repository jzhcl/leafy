import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 插件索引（检索）：三层回退 —— 远端 → 磁盘缓存 → 内嵌快照，内存里 6 小时不重复拉。
 *
 * 源地址可用环境变量 LEAFY_PLUGIN_CATALOG 覆盖：
 *   - http(s) 地址：按远端处理；
 *   - 本地目录（开发期，如 C:/Code/leafy-plugin）：读该目录下的 plugins.json；
 *   - 本地 .json 文件：直接读；
 *   - off：只用内嵌快照。
 *
 * 校验不通过的索引一律当作「没拉到」（不写缓存、不覆盖内存里的旧值），
 * 避免一个空列表被当成「插件都不存在」。
 */

/** 索引在仓库里的位置（leafy-plugin 仓库须为 public）。 */
const CATALOG_URL = 'https://raw.githubusercontent.com/jzhcl/leafy-plugin/main/plugins.json'

/**
 * 内嵌快照：与本模块同目录，随插件进程一起分发，远端与缓存都不可用时的兜底。
 * 内容须与远端 plugins.json 保持一致，索引字段变更后手工覆盖本文件。
 */
const SNAPSHOT_FILE = fileURLToPath(new URL('./catalog.snapshot.json', import.meta.url))

const TTL = 6 * 60 * 60 * 1000
/** 远端失败后隔多久再试（不是隔一个 TTL）。 */
const RETRY_AFTER = 60 * 1000
const FETCH_TIMEOUT = 6_000
const MAX_BYTES = 1 << 20
const ID_RE = /^[a-z0-9][a-z0-9-]*$/

const str = (v) => (typeof v === 'string' ? v.trim() : '')

/** 仓库内相对目录：不允许绝对路径、盘符、反斜杠，也不允许 . / .. 段。 */
function safeRelPath(p) {
    if (!p || p.includes('\\') || p.startsWith('/') || /^[a-z]:/i.test(p)) return false
    return !p.split('/').some((seg) => !seg || seg === '.' || seg === '..')
}

/**
 * 索引原文 → 可用条目；任何一项不合法就整条剔除，全部剔除则抛错（视作没拉到）。
 * @param {string|object} raw plugins.json 的原文或已解析对象
 */
export function parseCatalog(raw) {
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw
    const list = Array.isArray(data?.plugins) ? data.plugins : []
    const plugins = []
    const seen = new Set()

    for (const p of list) {
        const id = str(p?.id)
        const path = str(p?.path)
        if (!ID_RE.test(id) || !safeRelPath(path) || seen.has(id)) continue
        seen.add(id)

        const deps = p?.dependencies && typeof p.dependencies === 'object' ? p.dependencies : {}
        plugins.push({
            id,
            name: str(p?.name) || id,
            version: str(p?.version) || '0.0.0',
            path,
            description: str(p?.description),
            author: str(p?.author),
            aliases: (Array.isArray(p?.aliases) ? p.aliases : []).map(str).filter(Boolean),
            dependencies: Object.fromEntries(
                Object.entries(deps).filter(([k, v]) => str(k) && str(v)).map(([k, v]) => [str(k), str(v)]),
            ),
        })
    }

    if (plugins.length === 0) throw new Error('索引里没有可用插件')
    return { version: Number(data?.version) || 1, plugins }
}

/** 一条插件能被哪些名字指代（全部小写）：id、显示名、显式声明的短名。 */
function callNames(entry) {
    return [entry.id, entry.name, ...entry.aliases].map((n) => n.toLowerCase())
}

/**
 * 短名解析：name 指向唯一插件时返回该条目；指向多个或一个都没有时抛错并列出候选。
 * @param {{ plugins: object[] }} catalog
 * @param {string} name
 */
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
async function fetchText(src) {
    if (/^https?:\/\//i.test(src)) {
        const res = await fetch(src, {
            signal: AbortSignal.timeout(FETCH_TIMEOUT),
            headers: { 'User-Agent': 'leafy' },
        })
        if (!res.ok) throw new Error(`索引请求失败：HTTP ${res.status}`)
        const text = await res.text()
        if (text.length > MAX_BYTES) throw new Error('索引超过 1MB')
        return text
    }
    const path = src.startsWith('file:') ? fileURLToPath(src) : src
    return await readFile(path.toLowerCase().endsWith('.json') ? path : join(path, 'plugins.json'), 'utf8')
}

/** 内存里持有的索引；at 决定何时重新拉取。 */
let held = null

/** 丢掉内存里的索引，下次 readCatalog 重新拉取。 */
export function refreshCatalog() {
    held = null
}

/**
 * 取索引。origin 说明取自哪一层，error 说明为什么不是新鲜的远端索引（origin 为 remote 时为 null）。
 * @param {{ cacheFile?: string, force?: boolean }} [options] cacheFile 为空则不读写磁盘缓存
 */
export async function readCatalog({ cacheFile = '', force = false } = {}) {
    if (held && !force && Date.now() - held.at < TTL) return held

    const src = process.env.LEAFY_PLUGIN_CATALOG || CATALOG_URL
    let failure = new Error('索引源已关闭（LEAFY_PLUGIN_CATALOG=off）')

    if (src !== 'off') {
        try {
            const text = await fetchText(src)
            const { version, plugins } = parseCatalog(text)
            held = { origin: 'remote', source: src, version, plugins, error: null, at: Date.now() }
            if (cacheFile) {
                try {
                    await mkdir(dirname(cacheFile), { recursive: true })
                    await writeFile(cacheFile, text, 'utf8')
                } catch {
                    // 缓存写不进去不影响本次结果
                }
            }
            return held
        } catch (err) {
            failure = err
        }

        if (cacheFile) {
            try {
                const { version, plugins } = parseCatalog(await readFile(cacheFile, 'utf8'))
                held = stale('cache', cacheFile, version, plugins, failure)
                return held
            } catch {
                // 缓存不可用或已损坏，继续往内嵌快照走
            }
        }
    }

    const { version, plugins } = parseCatalog(await readFile(SNAPSHOT_FILE, 'utf8'))
    held = stale('builtin', SNAPSHOT_FILE, version, plugins, failure)
    return held
}

/** 非远端层的统一构造：标记为「该重试了」，并带上远端失败原因。 */
function stale(origin, source, version, plugins, failure) {
    return {
        origin,
        source,
        version,
        plugins,
        error: String(failure?.message ?? failure),
        at: Date.now() - TTL + RETRY_AFTER,
    }
}
